import type { Sql } from '../database/db';

/** The Postgres channel on which every committed change of a site is announced to every instance. */
export const CHANGES_CHANNEL = 'fieldsync_changes';

/** A change announced on {@link CHANGES_CHANNEL}: a site that changed, and when its mutation was applied. */
export interface ChangeNotice {
  siteId: string;
  /** Wall-clock time (ms since the epoch) the announcing transaction took just before it committed. */
  at: number;
}

const NOTICE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12});(\d{1,15})$/;

/**
 * The notice a payload carries (`<site id>;<ms>`, far below NOTIFY's 8000-byte limit; see
 * {@link announceChanges}), or undefined for one this server did not write.
 */
export function decodeNotice(payload: string): ChangeNotice | undefined {
  const match = NOTICE.exec(payload);
  return match?.[1] === undefined || match[2] === undefined ? undefined : { siteId: match[1], at: Number(match[2]) };
}

/**
 * Announces, in the caller's transaction, that these sites changed: one NOTIFY per site. Postgres
 * delivers notifications only once the transaction commits, and those of different transactions in
 * commit order; a transaction that rolls back announces nothing (PostgreSQL, NOTIFY). So a poke
 * never runs ahead of the change it announces, and a process that dies after the commit cannot lose
 * the announcement, as one sent by the application after the commit could.
 */
export async function announceChanges(c: Sql, siteIds: readonly string[], at: number): Promise<void> {
  if (siteIds.length === 0) return;
  await c.query(`SELECT pg_notify($1, site || ';' || $3::text) FROM unnest($2::text[]) AS site`, [
    CHANGES_CHANNEL,
    siteIds,
    String(at),
  ]);
}
