import { UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { MutationRejected, rejectWith, type ReceivedMutation, asMutationId, asClientId } from '@fieldsync/sync-core';
import { AccessService } from '../../src/access/access';
import { Clock } from '../../src/sync/clock';
import { Db } from '../../src/database/db';
import { ProblemException } from '../../src/common/problem';
import { PushService } from '../../src/sync/push.service';
import { announceChanges } from '../../src/notifications/change-notifications';
import { applyMutation, finishMutation, type LogEntry, type MutationRecord } from '../../src/sync/server-tx';
import { Metrics } from '../../src/observability/metrics';
import { mockDb, result, testMetrics, type MockDb } from './support';

// The mutation itself is applied by server-tx (tested on Postgres); here only the push loop matters.
jest.mock('../../src/sync/server-tx', () => ({ applyMutation: jest.fn(), finishMutation: jest.fn() }));
// The announcement is one statement in the mutation's transaction (tested on Postgres).
jest.mock('../../src/notifications/change-notifications', () => ({ announceChanges: jest.fn() }));
const apply = jest.mocked(applyMutation);
const finish = jest.mocked(finishMutation);
const announce = jest.mocked(announceChanges);

const NOW = new Date('2026-11-26T12:00:00.000Z');
const USER = { id: 'user-1', role: 'technician' as const };
const SIGNED_IN = { user: USER, tokenHash: Buffer.from('token hash') };
const CLIENT = asClientId('0b7f3c1e-2a4d-4e5f-8a6b-7c8d9e0f1a2b');
const NORTH = 'site-north';
const ENTRY: LogEntry = { siteId: NORTH, entity: 'ticket', id: 't1', op: 'put', data: { title: 'T' } };

const mutation = (id: number): ReceivedMutation => ({
  id: asMutationId(id),
  name: 'ticket.setStatus',
  args: { id: 't1' },
});

/**
 * The clients and mutation_results tables as the SQL of the push sees them: answers the statements
 * by their text and keeps the state the transaction writes.
 */
class FakeTables {
  last: number | undefined;
  readonly results = new Map<
    number,
    {
      status: string;
      code: string | null;
      message: string | null;
      details: unknown;
      sites: readonly string[] | null;
      version: string | null;
    }
  >();
  /** The user the client row belongs to (set by its first push). */
  owner: string | undefined;
  /** Whether the client id was retired. */
  retired = false;
  /** The change log's head; each change takes the next version. */
  head = 0;
  /** Statements in order, without their parameters, to check the locking order. */
  readonly statements: string[] = [];

  answer(sql: string, params: unknown[] = []) {
    const kind = sql.trim().split(/\s+/).slice(0, 3).join(' ');
    this.statements.push(kind);
    if (sql.includes('INSERT INTO clients') && sql.includes('retired_at')) {
      // retire: creates the row retired, or retires it if this user owns it.
      if (this.owner !== undefined && this.owner !== params[1]) return result([], 0);
      this.last ??= 0;
      this.owner ??= params[1] as string;
      this.retired = true;
      return result([{ last_mutation_id: String(this.last) }], 1);
    }
    if (sql.includes('INSERT INTO clients')) {
      this.last ??= 0;
      this.owner ??= params[1] as string;
      return result([], 1);
    }
    if (sql.includes('FROM clients') && sql.includes('FOR UPDATE')) {
      return result([{ last_mutation_id: String(this.last ?? 0), user_id: this.owner, retired: this.retired }]);
    }
    if (sql.includes('FROM clients')) {
      return result(this.last === undefined ? [] : [{ last_mutation_id: String(this.last), user_id: this.owner }]);
    }
    if (sql.includes('FROM mutation_results')) {
      const stored = this.results.get(params[1] as number);
      return result(stored ? [stored] : []);
    }
    throw new Error(`unexpected statement: ${sql}`);
  }

  /** What finishMutation writes: the result, the client's last id and the head. */
  finish(r: MutationRecord): number | undefined {
    const version = r.entries.length > 0 ? (this.head += r.entries.length) : undefined;
    this.results.set(r.mutationId, {
      status: r.status,
      code: r.code,
      message: r.message,
      details: r.details ?? null,
      sites: r.sites,
      version: version === undefined ? null : String(version),
    });
    this.last = r.mutationId;
    return version;
  }
}

/** The sites announced by each transaction that changed any, in order (an empty list sends no NOTIFY). */
const announced = () => announce.mock.calls.map(([, sites]) => sites).filter((sites) => sites.length > 0);

describe('PushService', () => {
  let push: PushService;
  let db: MockDb;
  let tables: FakeTables;
  /** The sites the user can access, as AccessService answers them. */
  let access: string[] | null;

  beforeEach(async () => {
    db = mockDb();
    tables = new FakeTables();
    access = [NORTH];
    db.query.mockImplementation((sql, params) => Promise.resolve(tables.answer(sql, params)));
    db.inTx.query.mockImplementation((sql, params) => Promise.resolve(tables.answer(sql, params)));
    apply.mockReset().mockResolvedValue([ENTRY]);
    finish.mockReset().mockImplementation((_c, r: MutationRecord) => {
      tables.statements.push('finish mutation');
      return Promise.resolve(tables.finish(r));
    });
    announce.mockReset().mockImplementation(() => {
      tables.statements.push('announce');
      return Promise.resolve();
    });
    const moduleRef = await Test.createTestingModule({
      providers: [
        PushService,
        { provide: Db, useValue: db },
        { provide: Metrics, useValue: testMetrics() },
        { provide: Clock, useValue: { now: () => NOW } },
        {
          provide: AccessService,
          // The user's token signs them in unless a test revokes it (null).
          useValue: { sitesIfStillSignedIn: () => Promise.resolve(access) },
        },
      ],
    }).compile();
    push = moduleRef.get(PushService);
  });

  describe('lastMutationId', () => {
    it('is 0 for an unknown client', async () => {
      await expect(push.lastMutationId(USER, CLIENT)).resolves.toBe(0);
    });

    it('converts the stored bigint to a number', async () => {
      tables.last = 42;
      tables.owner = USER.id;
      await expect(push.lastMutationId(USER, CLIENT)).resolves.toBe(42);
    });

    it("refuses another user's client with CLIENT_FORBIDDEN", async () => {
      tables.last = 42;
      tables.owner = 'someone-else';
      const run = push.lastMutationId(USER, CLIENT);
      await expect(run).rejects.toBeInstanceOf(ProblemException);
      await expect(run.catch((e: ProblemException) => [e.getStatus(), e.code])).resolves.toEqual([
        403,
        'CLIENT_FORBIDDEN',
      ]);
    });
  });

  describe('retire', () => {
    it('retires the client and returns the last id it handled', async () => {
      tables.last = 7;
      tables.owner = USER.id;
      await expect(push.retire(USER, CLIENT)).resolves.toEqual({ lastMutationId: 7 });
      expect(tables.retired).toBe(true);
    });

    it("refuses another user's client with 403 and changes nothing", async () => {
      tables.owner = 'someone-else';
      await expect(push.retire(USER, CLIENT)).rejects.toMatchObject({ code: 'CLIENT_FORBIDDEN', status: 403 });
      expect(tables.retired).toBe(false);
    });

    it('answers a transient database failure with 503', async () => {
      db.query.mockRejectedValueOnce(Object.assign(new Error('serialization'), { code: '40001' }));
      await expect(push.retire(USER, CLIENT)).rejects.toMatchObject({ code: 'TRANSIENT', status: 503 });
    });
  });

  describe('push', () => {
    it('refuses a new mutation under a retired client with 410 and the last handled id', async () => {
      tables.last = 3;
      tables.owner = USER.id;
      tables.retired = true;
      await expect(push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(4)] })).rejects.toMatchObject({
        code: 'CLIENT_RETIRED',
        status: 410,
        details: { lastMutationId: 3 },
      });
      expect(apply).not.toHaveBeenCalled();
    });

    it('still answers a copy of a handled mutation under a retired client', async () => {
      await push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(1)] });
      tables.retired = true;
      const res = await push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(1)] });
      expect(res.results).toEqual([{ id: 1, status: 'duplicate', version: 1 }]);
    });

    it('applies new mutations in order, each in its own transaction, and notifies their sites', async () => {
      const res = await push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(1), mutation(2)] });

      expect(res).toEqual({
        results: [
          { id: 1, status: 'applied', version: 1 },
          { id: 2, status: 'applied', version: 2 },
        ],
        lastMutationId: 2,
      });
      // Each mutation gets the user's sites as they are in its own transaction.
      expect(apply.mock.calls.map(([, sites, m, at]) => [sites, m.id, at])).toEqual([
        [[NORTH], 1, NOW],
        [[NORTH], 2, NOW],
      ]);
      expect(db.tx).toHaveBeenCalledTimes(2);
      expect(announced()).toEqual([[NORTH], [NORTH]]);
    });

    it('locks the client first, runs the mutator, and finishes with one statement that records it', async () => {
      apply.mockImplementation(() => {
        tables.statements.push('mutator');
        return Promise.resolve([ENTRY]);
      });
      await push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(1)] });
      expect(tables.statements).toEqual([
        'INSERT INTO clients',
        'SELECT last_mutation_id, user_id,',
        'mutator',
        // Announced in the transaction, before the change log's lock is taken by the last statement.
        'announce',
        'finish mutation',
        'SELECT last_mutation_id, user_id',
      ]);
      expect(announce).toHaveBeenCalledWith(db.inTx, [NORTH], expect.any(Number));
      expect(finish).toHaveBeenCalledWith(db.inTx, {
        clientId: CLIENT,
        mutationId: 1,
        status: 'applied',
        code: null,
        message: null,
        details: undefined,
        sites: null,
        entries: [ENTRY],
        at: NOW,
      });
      expect(db.inTx.savepoint).toHaveBeenCalledTimes(1);
    });

    it('answers copies of applied mutations as duplicates without applying them again', async () => {
      await push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(1), mutation(2)] });
      apply.mockClear();
      const res = await push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(1), mutation(2), mutation(3)] });
      expect(res.results).toEqual([
        { id: 1, status: 'duplicate', version: 1 },
        { id: 2, status: 'duplicate', version: 2 },
        { id: 3, status: 'applied', version: 3 },
      ]);
      expect(apply).toHaveBeenCalledTimes(1);
      expect(res.lastMutationId).toBe(3);
    });

    it('answers a rejected mutation with its reason, records it as handled and goes on', async () => {
      apply
        .mockResolvedValueOnce([ENTRY])
        .mockRejectedValueOnce(
          rejectWith('STATUS_CONFLICT', 'Status is now "done"', { current: 'done', allowed: ['open'] }),
        )
        .mockResolvedValueOnce([ENTRY]);
      const res = await push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(1), mutation(2), mutation(3)] });
      const rejection = {
        id: 2,
        status: 'rejected',
        code: 'STATUS_CONFLICT',
        message: 'Status is now "done"',
        details: { current: 'done', allowed: ['open'] },
      };
      expect(res).toEqual({
        results: [{ id: 1, status: 'applied', version: 1 }, rejection, { id: 3, status: 'applied', version: 2 }],
        lastMutationId: 3,
      });
      expect(announced()).toEqual([[NORTH], [NORTH]]);

      // A copy of the rejected mutation gets the same rejection back, without running the mutator.
      apply.mockClear();
      const again = await push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(2)] });
      expect(again.results).toEqual([rejection]);
      expect(apply).not.toHaveBeenCalled();
    });

    it('leaves out details a rejection does not have, also in the answer to a copy', async () => {
      apply.mockRejectedValueOnce(new MutationRejected('NOT_FOUND', 'Ticket no longer exists'));
      const first = await push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(1)] });
      const copy = await push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(1)] });
      const rejection = { id: 1, status: 'rejected', code: 'NOT_FOUND', message: 'Ticket no longer exists' };
      expect([first.results, copy.results]).toEqual([[rejection], [rejection]]);
    });

    it('answers a copy of a rejection with the code alone once the user lost a site the mutator saw', async () => {
      apply.mockImplementationOnce((_c, _sites, _m, _at, seen) => {
        seen?.add(NORTH);
        return Promise.reject(
          rejectWith('STATUS_CONFLICT', 'Status is now "done"', { current: 'done', allowed: ['open'] }),
        );
      });
      const first = await push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(1)] });
      expect(first.results).toEqual([
        expect.objectContaining({ code: 'STATUS_CONFLICT', details: expect.anything() as unknown }),
      ]);
      expect(tables.results.get(1)?.sites).toEqual([NORTH]);

      access = [];
      const copy = await push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(1)] });
      expect(copy.results).toEqual([
        {
          id: 1,
          status: 'rejected',
          code: 'STATUS_CONFLICT',
          message: expect.stringContaining('no longer have access'),
        },
      ]);
    });

    it('says the mutations were handled when the database fails only after the last of them', async () => {
      db.query.mockRejectedValueOnce(Object.assign(new Error('connection lost'), { code: '08006' }));
      await expect(push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(1)] })).rejects.toMatchObject({
        code: 'TRANSIENT',
        status: 503,
        message: expect.stringContaining('the mutations were handled') as unknown,
      });
      expect(tables.last).toBe(1);
    });

    it('answers a mutation that changed nothing without a version', async () => {
      apply.mockResolvedValueOnce([]);
      const res = await push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(1)] });
      expect(res.results).toEqual([{ id: 1, status: 'applied' }]);
      expect(announced()).toEqual([]);
    });

    it("refuses a push under another user's client id before it applies anything", async () => {
      tables.owner = 'someone-else';
      tables.last = 1;
      await expect(push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(2)] })).rejects.toMatchObject({
        code: 'CLIENT_FORBIDDEN',
        status: 403,
      });
      expect(apply).not.toHaveBeenCalled();
      expect(tables.last).toBe(1);
    });

    it('applies nothing once the token no longer signs the user in, also a copy, and answers 401', async () => {
      tables.owner = USER.id;
      tables.last = 1;
      access = null;
      await expect(
        push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(1), mutation(2)] }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(apply).not.toHaveBeenCalled();
      expect(tables.last).toBe(1);
      expect(announced()).toEqual([]);
    });

    it('answers a copy whose result has expired as a duplicate', async () => {
      tables.last = 5;
      const res = await push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(3)] });
      expect(res.results).toEqual([{ id: 3, status: 'duplicate' }]);
    });

    it('answers a gap in the mutation ids with 409 and the expected id', async () => {
      tables.last = 1;
      const run = push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(3)] });
      await expect(run).rejects.toMatchObject({ code: 'MUTATION_OUT_OF_ORDER', details: { expected: 2 } });
      await expect(run).rejects.toBeInstanceOf(ProblemException);
      await expect(run.catch((e: ProblemException) => e.getStatus())).resolves.toBe(409);
      expect(apply).not.toHaveBeenCalled();
    });

    it('answers an empty batch with the stored last mutation id', async () => {
      tables.last = 5;
      tables.owner = USER.id;
      await expect(push.push(SIGNED_IN, { clientId: CLIENT, mutations: [] })).resolves.toEqual({
        results: [],
        lastMutationId: 5,
      });
    });

    it('answers a transient failure with 503 and Retry-After, keeping the earlier mutations', async () => {
      apply
        .mockResolvedValueOnce([ENTRY])
        .mockRejectedValueOnce(Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }));
      const run = push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(1), mutation(2)] });
      await expect(run).rejects.toBeInstanceOf(ProblemException);
      await expect(run).rejects.toMatchObject({ code: 'TRANSIENT', retryAfterSeconds: 1 });
      expect(tables.last).toBe(1);
    });

    it('rejects a mutation whose mutator fails with a defect as INTERNAL and goes on', async () => {
      const error = jest.spyOn(Reflect.get(push, 'logger') as { error: (...a: unknown[]) => void }, 'error');
      error.mockImplementation(() => undefined);
      apply.mockRejectedValueOnce(new TypeError('x is not a function')).mockResolvedValueOnce([ENTRY]);
      const res = await push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(1), mutation(2)] });
      expect(res.results).toEqual([
        { id: 1, status: 'rejected', code: 'INTERNAL', message: 'The server could not apply this mutation' },
        { id: 2, status: 'applied', version: 1 },
      ]);
      expect(error).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(res)).not.toContain('not a function');
    });

    it('stops at a mutation whose transaction fails, keeping the earlier ones; its announcement is rolled back with it', async () => {
      // An error outside the mutator (here: the database answer of the last statement) fails the push.
      finish
        .mockImplementationOnce((_c, r: MutationRecord) => Promise.resolve(tables.finish(r)))
        .mockRejectedValueOnce(new Error('server bug'));
      await expect(
        push.push(SIGNED_IN, { clientId: CLIENT, mutations: [mutation(1), mutation(2), mutation(3)] }),
      ).rejects.toThrow('server bug');
      // The second announcement was made in the transaction that failed, which Postgres never delivers.
      expect(announced()).toEqual([[NORTH], [NORTH]]);
      expect(db.tx).toHaveBeenCalledTimes(2);
      expect(apply).toHaveBeenCalledTimes(2);
    });
  });
});
