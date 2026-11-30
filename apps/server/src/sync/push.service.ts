import { HttpStatus, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import {
  asLastMutationId,
  asVersion,
  MutationRejected,
  type ClientId,
  type LastMutationId,
  type MutationId,
  type MutationResult,
  type PushResponse,
  type ReceivedMutation,
  type Rejection,
  EXPIRED_REJECTION_MESSAGE,
  WITHHELD_REJECTION_MESSAGE,
} from '@fieldsync/sync-core';
import { AccessService, clientForbidden } from '../access/access';
import { announceChanges } from '../notifications/change-notifications';
import type { AuthUser, SignedIn } from '../access/auth';
import { Clock } from './clock';
import { Db, onlyRow, type TxSql } from '../database/db';
import { isTransient } from '../database/db-errors';
import { withLogContext } from '../common/logging';
import { Metrics } from '../observability/metrics';
import { ProblemException, retryLater } from '../common/problem';
import { applyMutation, finishMutation, type LogEntry, type MutationRecord } from './server-tx';

/** A mutation's result, and whether it answers a copy of a mutation handled before. */
interface Handled {
  result: MutationResult;
  copy: boolean;
}

interface StoredResult {
  status: 'applied' | 'rejected';
  code: Rejection['code'] | null;
  /** NULL for an applied mutation, and for a rejection whose reason has expired (see GcService). */
  message: string | null;
  details: Rejection['details'] | null;
  /** See {@link MutationRecord.sites}; NULL for an applied mutation, and for results stored before. */
  sites: string[] | null;
  version: string | null;
}

/** The result the client receives for a mutation the mutator refused. */
function rejected(
  id: MutationId,
  rejection: Pick<Rejection, 'code' | 'message'> & { details?: Rejection['details'] | undefined },
): MutationResult {
  return {
    id,
    status: 'rejected',
    code: rejection.code,
    message: rejection.message,
    ...(rejection.details === undefined ? {} : { details: rejection.details }),
  };
}

@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly metrics: Metrics,
    private readonly access: AccessService,
  ) {}

  /**
   * Applies the client's mutations in order, each in its own transaction, and answers each one.
   * Effectively once: a mutation is applied at most once however many copies of it arrive, at once
   * or later, and every copy is answered with the original outcome (see {@link applyOne}).
   * The user's role, sites and token are read again in each mutation's transaction: access that
   * changes while a long batch is applied counts from the next mutation on.
   */
  async push(signedIn: SignedIn, req: { clientId: ClientId; mutations: ReceivedMutation[] }): Promise<PushResponse> {
    const { user } = signedIn;
    const results: MutationResult[] = [];
    for (const m of req.mutations) {
      // Every record logged while the mutation is handled names it and its client (task 3.3.8).
      const result = await withLogContext({ clientId: req.clientId, mutationId: m.id, mutation: m.name }, () =>
        this.db
          .tx((c) => this.applyOne(c, signedIn, req.clientId, m))
          // A transient failure is a 503: this mutation was not applied, the ones before it were, and
          // the client's retry gets those answered as duplicates.
          .catch((err: unknown) => {
            throw isTransient(err) ? retryLater() : err;
          })
          .then((outcome) => {
            this.recordOutcome(outcome);
            return outcome.result;
          }),
      );
      results.push(result);
    }
    // Every mutation of the request is handled by now: a transient failure here must not say that
    // nothing was applied. A retry gets the outcomes as copies.
    const lastMutationId = await this.lastMutationId(user, req.clientId).catch((err: unknown) => {
      throw isTransient(err)
        ? retryLater(
            'The database is busy or unavailable; the mutations were handled, send them again for their results',
          )
        : err;
    });
    return { results, lastMutationId };
  }

  /**
   * Retires a client id of this user: from now on no new mutation is applied under it (copies of
   * handled ones are still answered). Idempotent; an id nobody used yet is recorded as retired, so it
   * can never be used. Takes the client's row lock like a push, so a push in progress finishes first.
   * Returns the last mutation id the server handled under it, which no later request can change.
   * An id another user owns is refused with 403 CLIENT_FORBIDDEN, as in push and pull.
   */
  async retire(user: AuthUser, clientId: ClientId): Promise<{ lastMutationId: LastMutationId }> {
    const { rows } = await this.db
      .query<{ last_mutation_id: string }>(
        `INSERT INTO clients (client_id, user_id, last_mutation_id, retired_at) VALUES ($1, $2, 0, $3)
         ON CONFLICT (client_id) DO UPDATE SET retired_at = coalesce(clients.retired_at, EXCLUDED.retired_at)
          WHERE clients.user_id = EXCLUDED.user_id
         RETURNING last_mutation_id`,
        [clientId, user.id, this.clock.now()],
      )
      .catch((err: unknown) => {
        throw isTransient(err) ? retryLater() : err;
      });
    const [retired] = rows;
    if (!retired) throw this.refuse(user, clientId);
    return { lastMutationId: asLastMutationId(Number(retired.last_mutation_id)) };
  }

  /**
   * The last mutation id the user's client has applied: 0 for an id nobody has used. Another user's
   * client id is refused here too (F-33), so that a batch without mutations, which never reaches
   * {@link applyOne}, cannot read it.
   */
  async lastMutationId(user: AuthUser, clientId: ClientId): Promise<LastMutationId> {
    const { rows } = await this.db.query<{ last_mutation_id: string; user_id: string }>(
      `SELECT last_mutation_id, user_id FROM clients WHERE client_id = $1`,
      [clientId],
    );
    const [client] = rows;
    if (!client) return 0;
    if (client.user_id !== user.id) throw this.refuse(user, clientId);
    return asLastMutationId(Number(client.last_mutation_id));
  }

  /**
   * One mutation in the caller's transaction. The client's row is locked first, so copies of a
   * mutation (and different mutations of one client) run one after another: the copy that gets the
   * lock second sees the last applied id the first one committed. The mutator then runs in a
   * savepoint, taken after the lock so that rolling back to it keeps the lock (PostgreSQL 13.3.2).
   * Locks are always taken in this order: client row, entity rows (tickets, then parts, by id),
   * `log_head` last.
   */
  private async applyOne(c: TxSql, signedIn: SignedIn, clientId: ClientId, m: ReceivedMutation): Promise<Handled> {
    const { user } = signedIn;
    const { last, ownerId, retired } = await this.lockClient(c, clientId, user.id);
    if (ownerId !== user.id) throw this.refuse(user, clientId);
    // Access as it is now, in this mutation's transaction: the role may have changed since the request
    // was authenticated, and a token replaced or revoked meanwhile applies nothing more (401; the
    // mutations before this one stay applied, and the client's retry gets them as copies).
    const sites = await this.access.sitesIfStillSignedIn(c, user, signedIn.tokenHash);
    if (sites === null) throw new UnauthorizedException();
    if (m.id <= last) return { result: await this.previousResult(c, sites, clientId, m.id), copy: true };
    if (retired) {
      // Its owner continues under another id: nothing new is applied under this one, so a late copy
      // of an old request cannot apply a mutation the client has since sent again under the new id.
      throw new ProblemException(HttpStatus.GONE, 'CLIENT_RETIRED', `Client ${clientId} was retired`, {
        lastMutationId: last,
      });
    }
    if (m.id !== last + 1) {
      // A gap: the mutations between were never received. The client cannot fill it (it would have
      // to renumber mutations a delayed copy of an older request may still carry), so it is told.
      throw new ProblemException(
        HttpStatus.CONFLICT,
        'MUTATION_OUT_OF_ORDER',
        `Mutation ${m.id} does not follow the last applied one; expected ${last + 1}`,
        { expected: last + 1 },
      );
    }
    const at = this.clock.now();
    let result: MutationResult;
    let entries: LogEntry[] = [];
    const seen = new Set<string>();
    try {
      entries = await c.savepoint(() => applyMutation(c, sites, m, at, seen));
      result = { id: m.id, status: 'applied' };
    } catch (err) {
      if (err instanceof MutationRejected) {
        // The rejection is recorded like an application: the mutation is final and the next follows.
        // Checked first: its message may hold text the client sent, which must not make it transient.
        result = rejected(m.id, err);
      } else if (isTransient(err)) {
        throw err;
      } else {
        // The same mutation would fail the same way on every retry (a defect of the mutator or of the
        // data, not of the moment): it is rejected, so the queue behind it moves on.
        this.logger.error({ event: 'mutation.failed', err }, 'A mutation failed and is rejected as INTERNAL');
        result = rejected(m.id, { code: 'INTERNAL', message: 'The server could not apply this mutation' });
      }
    }
    // In the transaction, so the streams of every instance hear of the change once it commits, and
    // before the change log's lock is taken, which this extra statement must not hold up. Wall-clock
    // time, for the delay until the pokes go out (the mutation's own time comes from the Clock).
    await announceChanges(c, [...new Set(entries.map((e) => e.siteId))], Date.now());
    // Last: one statement records the outcome and appends the changes; the change log's ordering
    // lock is held from here to the commit only.
    const version = await finishMutation(c, {
      clientId,
      mutationId: m.id,
      status: result.status === 'rejected' ? 'rejected' : 'applied',
      code: result.status === 'rejected' ? result.code : null,
      message: result.status === 'rejected' ? result.message : null,
      details: result.status === 'rejected' ? result.details : undefined,
      sites: result.status === 'rejected' ? [...seen] : null,
      entries,
      at,
    });
    if (result.status === 'applied' && version !== undefined) result = { ...result, version: asVersion(version) };
    return { result, copy: false };
  }

  /** A request under another user's client id: logged as a security event (without any secret), refused. */
  private refuse(user: AuthUser, clientId: ClientId): ProblemException {
    this.logger.warn(
      { event: 'client.refused', userId: user.id, clientId },
      'A user was refused a client id that belongs to another user',
    );
    return clientForbidden(clientId);
  }

  /**
   * Counts the outcome and writes one record per handled mutation: first rejections at info, the rest
   * at debug (the client and the mutation come from the log context). A copy counts as a copy,
   * whatever its original outcome, so each rejection is counted once.
   */
  private recordOutcome({ result, copy }: Handled): void {
    if (copy) {
      this.metrics.mutationHandled('duplicate');
      this.logger.debug({ event: 'mutation.duplicate' }, 'A copy of a handled mutation was answered');
    } else if (result.status === 'rejected') {
      this.metrics.mutationHandled('rejected', result.code);
      this.logger.log({ event: 'mutation.rejected', code: result.code }, 'A mutation was rejected');
    } else {
      this.metrics.mutationHandled('applied');
      this.logger.debug({ event: 'mutation.applied' }, 'A mutation was applied');
    }
  }

  /**
   * Locks the client's row, creating it on its first push; returns its last applied id, its owner and
   * whether it was retired.
   */
  private async lockClient(
    c: TxSql,
    clientId: ClientId,
    userId: string,
  ): Promise<{ last: LastMutationId; ownerId: string; retired: boolean }> {
    await c.query(
      `INSERT INTO clients (client_id, user_id, last_mutation_id) VALUES ($1, $2, 0)
       ON CONFLICT (client_id) DO NOTHING`,
      [clientId, userId],
    );
    // The row exists: the statement before inserted it, or it was there.
    const client = onlyRow(
      await c.query<{ last_mutation_id: string; user_id: string; retired: boolean }>(
        `SELECT last_mutation_id, user_id, retired_at IS NOT NULL AS retired FROM clients WHERE client_id = $1 FOR UPDATE`,
        [clientId],
      ),
      'the client row',
    );
    return {
      last: asLastMutationId(Number(client.last_mutation_id)),
      ownerId: client.user_id,
      retired: client.retired,
    };
  }

  /**
   * The answer for a copy of a mutation that was already handled: its rejection, or "duplicate" if
   * it was applied. The result of an applied mutation goes with its changes (or, if it changed
   * nothing, after `MUTATION_RESULT_RETENTION_SECONDS`); such a copy is answered as a duplicate. A
   * rejection keeps its code for good, and its reason until that retention ends.
   *
   * A rejection's message and details may show data of the sites the mutator saw (a field's current
   * value, a status, a quantity). They are the user's to see only while the user can still access
   * those sites (task 3.3.4): once access to one of them is gone, the copy gets the code alone, with
   * a message that says so. The code is the outcome of the user's own mutation, which stays final.
   */
  private async previousResult(
    c: TxSql,
    accessible: readonly string[],
    clientId: ClientId,
    id: MutationId,
  ): Promise<MutationResult> {
    const { rows } = await c.query<StoredResult>(
      `SELECT status, code, message, details, sites, version
         FROM mutation_results WHERE client_id = $1 AND mutation_id = $2`,
      [clientId, id],
    );
    const stored = rows[0];
    if (stored?.status === 'rejected' && stored.code !== null && stored.message === null) {
      // Past the retention only the outcome and its code are kept (see GcService).
      return rejected(id, { code: stored.code, message: EXPIRED_REJECTION_MESSAGE });
    }
    if (stored?.status === 'rejected' && stored.code !== null && stored.message !== null) {
      if (!stillVisible(accessible, stored.sites)) {
        return rejected(id, { code: stored.code, message: WITHHELD_REJECTION_MESSAGE });
      }
      return rejected(id, {
        code: stored.code,
        message: stored.message,
        ...(stored.details === null ? {} : { details: stored.details }),
      });
    }
    const version = stored?.version;
    return version === null || version === undefined
      ? { id, status: 'duplicate' }
      : { id, status: 'duplicate', version: asVersion(Number(version)) };
  }
}

/** Whether the user can access every one of the sites; unknown sites (NULL) are not. */
function stillVisible(accessible: readonly string[], sites: MutationRecord['sites']): boolean {
  if (sites === null) return false;
  const allowed = new Set(accessible);
  return sites.every((site) => allowed.has(site));
}
