import { Injectable } from '@nestjs/common';
import { asVersion, type EntityName, type Row, type SnapshotKey, type SnapshotPage } from '@fieldsync/sync-core';
import { AccessService } from './access';
import type { AuthUser } from './auth';
import { Db, onlyRow, type TxSql } from './db';
import { isTransient } from './db-errors';
import { retryLater } from './problem';
import { aheadOfLog, resetRequired } from './log-floor';
import { Metrics } from './metrics';

/** The first page of a snapshot of the sites $1, at most $2 rows (index `entities_snapshot_idx`). */
export const SNAPSHOT_FIRST_PAGE_SQL = `SELECT entity, id, site_id, data FROM entities
 WHERE NOT deleted AND site_id = ANY($1::uuid[])
 ORDER BY site_id, entity, id
 LIMIT $2`;

/** The page after the key ($2, $3, $4) (keyset pagination through `entities_snapshot_idx`). */
export const SNAPSHOT_NEXT_PAGE_SQL = `SELECT entity, id, site_id, data FROM entities
 WHERE NOT deleted AND site_id = ANY($1::uuid[]) AND (site_id, entity, id) > ($2::uuid, $3::text, $4::uuid)
 ORDER BY site_id, entity, id
 LIMIT $5`;

interface EntityRow {
  entity: EntityName;
  id: string;
  site_id: string;
  data: Row;
}

/** What a snapshot page asks for, as the controller validated it. */
export interface SnapshotQuery {
  watermark?: number | undefined;
  after?: SnapshotKey | undefined;
  limit: number;
  /** Only these sites, as far as the user can access them (a client loading sites it was granted). */
  sites?: readonly string[];
}

/**
 * Snapshots of the live state for clients that start, or restart after a reset: pages of live rows
 * of the user's sites in key order `(site_id, entity, id)`, then the change log from the snapshot's
 * watermark.
 *
 * Why that converges whatever is written meanwhile: each page shows its rows as they are when it is
 * read, not as of the watermark W. A row that did not change after W reads the same in every page.
 * Every change after W is in the log after W, in commit order and without gaps (see finishMutation),
 * so the pull from W ends each changed row at its last change: one created behind the page cursor,
 * deleted before its page, moved to another site or edited after its page are all put right by the
 * log. The client replaces its state only once it has pulled the log (`SyncClient`), so an older
 * value replayed from the log over a newer one read in a page never shows. The log after W is kept
 * while W is at or above the floor; a snapshot whose watermark fell below it is answered 410 and
 * starts again.
 */
@Injectable()
export class SnapshotService {
  constructor(
    private readonly db: Db,
    private readonly access: AccessService,
    private readonly metrics: Metrics,
  ) {}

  /**
   * One page, read in one read-only REPEATABLE READ transaction with the head and floor of the log.
   * The page carries that head: every row of it holds no change after it, so once the client has
   * pulled the log up to the highest head of its pages, the rows and the log form one state of the
   * server (see `SnapshotPage.head`). Throws 410 RESET_REQUIRED for a watermark below the floor of the
   * log or above its head.
   */
  page(user: AuthUser, query: SnapshotQuery): Promise<SnapshotPage> {
    return this.db
      .tx((c) => this.read(c, user, query), { isolation: 'REPEATABLE READ', readOnly: true })
      .then((page) => {
        // A first page of all the user's sites, once read, starts a full reload: a new client, or
        // one after a reset (task 3.3.8). A client loading only sites it was granted asks for those.
        if (query.watermark === undefined && query.after === undefined && query.sites === undefined) {
          this.metrics.snapshots.inc();
        }
        return page;
      })
      .catch((err: unknown) => {
        throw isTransient(err) ? retryLater() : err;
      });
  }

  private async read(c: TxSql, user: AuthUser, query: SnapshotQuery): Promise<SnapshotPage> {
    const ends = await c.query<{ head: string; floor: string }>(
      `SELECT h.version AS head, f.version AS floor FROM log_head h, log_floor f WHERE h.id = 1 AND f.id = 1`,
    );
    const logEnds = onlyRow(ends, 'the head and floor of the log');
    const head = Number(logEnds.head);
    const floor = Number(logEnds.floor);
    const watermark = query.watermark ?? head;
    if (watermark < floor) {
      this.metrics.resets.inc({ route: 'snapshot', reason: 'below_floor' });
      throw resetRequired(floor);
    }
    if (watermark > head) {
      this.metrics.resets.inc({ route: 'snapshot', reason: 'ahead_of_head' });
      throw aheadOfLog(floor, head);
    }

    const sites = await this.access.sites(c, user);
    // Asking for a site the user cannot access returns none of its rows: the filter is the access.
    const read = query.sites === undefined ? sites : sites.filter((s) => query.sites?.includes(s));
    // One row more than the page tells whether another page follows.
    const { rows } =
      query.after === undefined
        ? await c.query<EntityRow>(SNAPSHOT_FIRST_PAGE_SQL, [read, query.limit + 1])
        : await c.query<EntityRow>(SNAPSHOT_NEXT_PAGE_SQL, [
            read,
            query.after.siteId,
            query.after.entity,
            query.after.id,
            query.limit + 1,
          ]);
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      watermark: asVersion(watermark),
      head: asVersion(head),
      rows: page.map((r) => ({ entity: r.entity, id: r.id, siteId: r.site_id, data: r.data })),
      next: rows.length > query.limit && last ? { siteId: last.site_id, entity: last.entity, id: last.id } : null,
      sites,
    };
  }
}
