import { Injectable, Logger } from '@nestjs/common';
import {
  asLastMutationId,
  asVersion,
  type Change,
  type ClientId,
  type LastMutationId,
  type PullResponse,
} from '@fieldsync/sync-core';
import { AccessService, clientForbidden } from './access';
import type { AuthUser } from './auth';
import { Db, onlyRow, type TxSql } from './db';
import { isTransient } from './db-errors';
import { retryLater } from './problem';
import { aheadOfLog, resetRequired } from './log-floor';
import { Metrics } from './metrics';
import { Clock } from './clock';

/**
 * A page of the log for some sites: changes after the cursor ($1) up to the head ($2) of the sites
 * $3, at most $4. Served by the primary key or by `change_log_site_version_idx`, as the planner
 * finds cheaper (README, Indexes; checked by `indexes.spec.ts`).
 */
export const PULL_PAGE_SQL = `SELECT version, site_id, entity, entity_id, op, data, created_at
  FROM change_log
 WHERE version > $1 AND version <= $2 AND site_id = ANY($3::uuid[])
 ORDER BY version
 LIMIT $4`;

interface LogRow {
  version: string;
  site_id: string;
  entity: Change['entity'];
  entity_id: string;
  op: 'put' | 'del';
  data: Change['data'];
  created_at: Date;
}

@Injectable()
export class PullService {
  private readonly logger = new Logger(PullService.name);

  constructor(
    private readonly db: Db,
    private readonly access: AccessService,
    private readonly clock: Clock,
    private readonly metrics: Metrics,
  ) {}

  /**
   * Up to `limit` changes after `cursor`, read with everything else in one read-only REPEATABLE READ
   * transaction, so the page, the head of the log and the client's last mutation id come from one
   * snapshot. Versions become visible in commit order (see `finishMutation`), so the snapshot holds
   * every version up to its head and no later one. When the page is not full the cursor moves to that
   * head, past changes the user does not see, so a client with nothing new does not read the same
   * rows again; `hasMore` is true exactly when changes after the page exist in the snapshot. `head`
   * is that snapshot's head: a client that pulls until its cursor reaches the head of its first page
   * stops after a bounded number of pages however fast others write.
   *
   * Throws 410 RESET_REQUIRED when the cursor is below the floor of the log (the changes after it are
   * partly collected) or above its head (the database went back to an older state): either way the
   * client has to reload its state from a snapshot (see SnapshotService).
   */
  pull(user: AuthUser, cursor: number, limit: number, clientId?: ClientId): Promise<PullResponse> {
    return this.db
      .tx((c) => this.page(c, user, cursor, limit, clientId), { isolation: 'REPEATABLE READ', readOnly: true })
      .then(({ response, writtenAt }) => {
        // Task 3.3.8: the time from each change being written to a client receiving it, once the
        // page is read (`created_at` comes from the Clock of the instance that applied the change).
        const now = this.clock.now().getTime();
        for (const at of writtenAt) this.metrics.changeDelivery.observe(Math.max(0, now - at) / 1000);
        return response;
      })
      .catch((err: unknown) => {
        throw isTransient(err) ? retryLater() : err;
      });
  }

  private async page(
    c: TxSql,
    user: AuthUser,
    cursor: number,
    limit: number,
    clientId?: ClientId,
  ): Promise<{ response: PullResponse; writtenAt: number[] }> {
    const ends = await c.query<{ head: string; floor: string }>(
      `SELECT h.version AS head, f.version AS floor FROM log_head h, log_floor f WHERE h.id = 1 AND f.id = 1`,
    );
    const logEnds = onlyRow(ends, 'the head and floor of the log');
    const headVersion = Number(logEnds.head);
    const floor = Number(logEnds.floor);
    if (cursor < floor) {
      this.metrics.resets.inc({ route: 'pull', reason: 'below_floor' });
      throw resetRequired(floor);
    }
    if (cursor > headVersion) {
      this.metrics.resets.inc({ route: 'pull', reason: 'ahead_of_head' });
      throw aheadOfLog(floor, headVersion);
    }
    // Every page is filtered, whatever the cursor: the original filtered only the first one (F-07).
    const sites = await this.access.sites(c, user);

    // One row more than the page tells whether more changes follow.
    const { rows } = await c.query<LogRow>(PULL_PAGE_SQL, [cursor, headVersion, sites, limit + 1]);
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const changes: Change[] = page.map((r) => ({
      version: asVersion(Number(r.version)),
      entity: r.entity,
      id: r.entity_id,
      siteId: r.site_id,
      op: r.op,
      data: r.data,
    }));

    let lastMutationId: LastMutationId = 0;
    if (clientId) {
      const res = await c.query<{ last_mutation_id: string; user_id: string }>(
        `SELECT last_mutation_id, user_id FROM clients WHERE client_id = $1`,
        [clientId],
      );
      const client = res.rows[0];
      // Another user's client id is refused (F-33); one nobody has used yet has handled nothing.
      if (client && client.user_id !== user.id) {
        this.logger.warn(
          { event: 'client.refused', userId: user.id, clientId },
          'A user was refused a client id that belongs to another user',
        );
        throw clientForbidden(clientId);
      }
      lastMutationId = client ? asLastMutationId(Number(client.last_mutation_id)) : 0;
    }

    return {
      response: {
        changes,
        // A page with more after it is full, so it has a last change.
        nextCursor: hasMore ? (changes.at(-1)?.version ?? asVersion(cursor)) : asVersion(headVersion),
        hasMore,
        lastMutationId,
        head: asVersion(headVersion),
        // From this snapshot too: the client drops sites missing here and loads new ones (3.3.4).
        sites,
      },
      writtenAt: page.map((r) => r.created_at.getTime()),
    };
  }
}
