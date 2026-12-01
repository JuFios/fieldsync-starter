import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { asMutationId } from '@fieldsync/sync-core';
import type { Mutation, PushResponse } from '@fieldsync/sync-core';
import { firstOf, precondition } from '@fieldsync/test-kit';
import type { Problem } from '../../src/common/problem';
import type { TestUser } from '../support/fixtures';
import type { ApiResponse } from '../support/http';
import { describeWithDb, useIntegration } from '../support/integration';

/**
 * A client retries a push whose answer it did not get, and a flaky network can deliver the same
 * request several times at once. However many copies arrive, and however they interleave, a
 * mutation is applied once, and every copy is answered with what happened to it. Copies of one
 * client wait in line for its row; on a busy machine a wait can outlast lock_timeout, and that copy
 * is answered 503 (nothing applied) until it is sent again.
 */
describeWithDb('parallel duplicates of one mutation', () => {
  const ctx = useIntegration();
  const COPIES = 50;
  const ROUNDS = 100;
  /** Times a copy is sent before a 503 counts as its answer: a server that stays busy is a failure. */
  const MAX_ATTEMPTS = 5;

  const push = (user: TestUser, clientId: string, mutations: Mutation[]) =>
    ctx.api.post<PushResponse>('/sync/push', { clientId, mutations }, user.token);

  /** Whether an answer is a transient refusal: a 503 TRANSIENT, which applied nothing. */
  function isTransient(answer: ApiResponse): answer is ApiResponse<Problem> {
    const body: unknown = answer.body;
    return (
      answer.status === 503 && typeof body === 'object' && body !== null && 'code' in body && body.code === 'TRANSIENT'
    );
  }

  /**
   * Pushes as a client does: after a 503 TRANSIENT it sends the same request again once the
   * Retry-After delay has passed. Every other answer is final; a transient refusal without a delay
   * to wait for fails the test.
   */
  async function pushUntilAnswered(
    user: TestUser,
    clientId: string,
    mutations: Mutation[],
    onTransient?: (answer: ApiResponse<Problem>) => void,
  ): Promise<ApiResponse<PushResponse>> {
    for (let attempt = 1; ; attempt += 1) {
      const answer = await push(user, clientId, mutations);
      if (!isTransient(answer)) return answer;
      onTransient?.(answer);
      if (attempt === MAX_ATTEMPTS) return answer;
      const retryAfter = Number(answer.headers['retry-after']);
      if (!Number.isSafeInteger(retryAfter) || retryAfter < 1) {
        throw new Error(`A transient refusal must say when to retry; Retry-After: ${answer.headers['retry-after']}`);
      }
      await sleep(retryAfter * 1_000);
    }
  }

  async function partWithQuantity(user: TestUser, site: string, quantity: number): Promise<string> {
    const ticket = randomUUID();
    const part = randomUUID();
    const res = await push(user, randomUUID(), [
      {
        id: asMutationId(1),
        name: 'ticket.create',
        args: { id: ticket, siteId: site, title: 'Pump', description: '' },
      },
      {
        id: asMutationId(2),
        name: 'part.add',
        args: { id: part, ticketId: ticket, siteId: site, name: 'Seal', quantity },
      },
    ]);
    precondition(res.status === 201, `setup push answered ${res.status}`);
    return part;
  }

  async function quantityOf(part: string): Promise<number> {
    const { rows } = await ctx.db.query<{ q: number }>(
      `SELECT (data->>'quantity')::int AS q FROM entities WHERE entity = 'part' AND id = $1`,
      [part],
    );
    return firstOf(rows).q;
  }

  it(`applies an adjustment pushed ${COPIES} times at once exactly once, in each of ${ROUNDS} rounds`, async () => {
    const site = await ctx.fixtures.site();
    const tech = await ctx.fixtures.technician(site);
    for (let round = 1; round <= ROUNDS; round += 1) {
      const part = await partWithQuantity(tech, site, 1);
      const clientId = randomUUID();
      const adjust: Mutation = { id: asMutationId(1), name: 'part.adjust', args: { id: part, siteId: site, delta: 1 } };
      // How many copies were refused for a while: shown with a failed round, to tell a busy machine
      // from a server that gives up on copies.
      let refused = 0;
      const answers = await Promise.all(
        Array.from({ length: COPIES }, () => pushUntilAnswered(tech, clientId, [adjust], () => (refused += 1))),
      );
      const outcome = {
        round,
        refused,
        statuses: [...new Set(answers.map((a) => a.status))],
        applied: answers.filter((a) => a.body.results?.[0]?.status === 'applied').length,
        quantity: await quantityOf(part),
      };
      expect(outcome).toEqual({ round, refused, statuses: [201], applied: 1, quantity: 2 });
    }
  }, 300_000);

  it('applies a mutation once when its copies cannot get the client row in time', async () => {
    const site = await ctx.fixtures.site();
    const tech = await ctx.fixtures.technician(site);
    const part = await partWithQuantity(tech, site, 1);
    const clientId = randomUUID();
    const adjust = (id: number): Mutation => ({
      id: asMutationId(id),
      name: 'part.adjust',
      args: { id: part, siteId: site, delta: 1 },
    });
    // The client's row exists after its first push.
    precondition((await push(tech, clientId, [adjust(1)])).status === 201, 'the first push failed');

    // The test's own connection holds the row, as a copy would that a busy machine keeps from committing.
    const holder = await ctx.db.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM clients WHERE client_id = $1 FOR UPDATE', [clientId]);
      let refuse!: (answer: ApiResponse<Problem>) => void;
      const firstRefusal = new Promise<ApiResponse<Problem>>((resolve) => (refuse = resolve));
      const copies = Array.from({ length: COPIES }, () => pushUntilAnswered(tech, clientId, [adjust(2)], refuse));
      // Without a refusal the copies all end first, and the check below says so.
      const refused = await Promise.race([firstRefusal, Promise.all(copies).then(() => undefined)]);
      expect({
        status: refused?.status,
        retryAfter: refused?.headers['retry-after'],
        code: refused?.body.code,
        quantity: await quantityOf(part),
      }).toEqual({ status: 503, retryAfter: '1', code: 'TRANSIENT', quantity: 2 });
      await holder.query('ROLLBACK');
      const answers = await Promise.all(copies);
      expect({
        statuses: [...new Set(answers.map((a) => a.status))],
        applied: answers.filter((a) => a.body.results?.[0]?.status === 'applied').length,
        quantity: await quantityOf(part),
      }).toEqual({ statuses: [201], applied: 1, quantity: 3 });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });

  it('answers every copy of a rejected mutation with the same rejection, the first one included', async () => {
    const site = await ctx.fixtures.site();
    const tech = await ctx.fixtures.technician(site);
    const part = await partWithQuantity(tech, site, 1);
    const clientId = randomUUID();
    const tooMuch: Mutation = { id: asMutationId(1), name: 'part.adjust', args: { id: part, siteId: site, delta: -5 } };
    const answers = await Promise.all(
      Array.from({ length: COPIES }, () => pushUntilAnswered(tech, clientId, [tooMuch])),
    );
    const rejection = {
      status: 201,
      results: [
        {
          id: 1,
          status: 'rejected',
          code: 'NEGATIVE_QUANTITY',
          message: 'Quantity cannot go below zero',
          details: { quantity: 1, delta: -5 },
        },
      ],
    };
    expect(answers.map((a) => ({ status: a.status, results: a.body.results }))).toEqual(
      Array.from({ length: COPIES }, () => rejection),
    );
    expect(await quantityOf(part)).toBe(1);
  });

  it('answers a retried push of a rejected mutation with the rejection again', async () => {
    const site = await ctx.fixtures.site();
    const tech = await ctx.fixtures.technician(site);
    const part = await partWithQuantity(tech, site, 1);
    const clientId = randomUUID();
    const tooMuch: Mutation = { id: asMutationId(1), name: 'part.adjust', args: { id: part, siteId: site, delta: -5 } };
    const first = await push(tech, clientId, [tooMuch]);
    const retry = await push(tech, clientId, [tooMuch]);
    expect(retry.body).toEqual(first.body);
  });

  it('applies overlapping batches of one client once each and in order', async () => {
    const site = await ctx.fixtures.site();
    const tech = await ctx.fixtures.technician(site);
    const part = await partWithQuantity(tech, site, 1);
    const clientId = randomUUID();
    const adjust = (id: number): Mutation => ({
      id: asMutationId(id),
      name: 'part.adjust',
      args: { id: part, siteId: site, delta: id },
    });
    // A retry that adds the next mutations races the original request.
    const answers = await Promise.all([
      pushUntilAnswered(tech, clientId, [adjust(1)]),
      pushUntilAnswered(tech, clientId, [adjust(1), adjust(2)]),
      pushUntilAnswered(tech, clientId, [adjust(1), adjust(2), adjust(3)]),
      pushUntilAnswered(tech, clientId, [adjust(1)]),
    ]);
    expect(answers.map((a) => a.status)).toEqual([201, 201, 201, 201]);
    expect(await quantityOf(part)).toBe(1 + 1 + 2 + 3);
  });
});
