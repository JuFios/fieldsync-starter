import { applySiteChanges, intersect, keepSites } from './replication';
import type { PullResponse, Row, SnapshotPage, SnapshotRequest, Version } from './types';

/** The requests a load reads through, bound to the client (its id, signal, timeout and page size). */
export interface SnapshotSource {
  snapshot(request: Omit<SnapshotRequest, 'limit'>): Promise<SnapshotPage>;
  pull(from: Version): Promise<PullResponse>;
}

/**
 * The pages of a snapshot, read into a separate map. Rows of a page may hold changes after the
 * watermark, but none after the page's head; `consistentAt` is the highest head of the pages. Once
 * the log after the watermark is applied up to it, the rows are one state of the server (the point
 * of consistency, `SnapshotPage.head`), however fast others wrote meanwhile.
 */
interface SnapshotPages {
  rows: Map<string, Row>;
  /** The sites every page served: only their rows are complete. */
  sites: Set<string>;
  watermark: Version;
  consistentAt: Version;
}

async function readPages(source: SnapshotSource, sites?: readonly string[]): Promise<SnapshotPages> {
  const only = sites === undefined ? {} : { sites };
  const rows = new Map<string, Row>();
  let page = await source.snapshot(only);
  const { watermark } = page;
  let consistentAt = page.head;
  let covered: Set<string> = new Set(sites ?? page.sites);
  for (;;) {
    if (page.head > consistentAt) consistentAt = page.head;
    covered = intersect(covered, page.sites);
    for (const row of page.rows) {
      if (covered.has(row.siteId)) rows.set(`${row.entity}/${row.id}`, row.data);
    }
    if (page.next === null) break;
    page = await source.snapshot({ ...only, watermark, after: page.next });
  }
  keepSites(rows, covered);
  return { rows, sites: covered, watermark, consistentAt };
}

/** A full snapshot with the log read after it, staged: what the client replaces its state with. */
export interface LoadedSnapshot {
  rows: Map<string, Row>;
  /** The sites every page and every pull served: a site granted in between is loaded later. */
  sites: Set<string>;
  /** Where the client pulls from next. */
  cursor: Version;
  consistentAt: Version;
  /** The first and the last pull of the log after the watermark (they settle the queue). */
  first: PullResponse;
  last: PullResponse;
}

/**
 * Reads every page of a snapshot of the user's sites, then the change log from its watermark up to
 * the point of consistency, into a separate map: nothing in between ever reaches the client's view.
 * Waiting for a pull without more changes instead would never end under constant writes.
 */
export async function readSnapshot(source: SnapshotSource): Promise<LoadedSnapshot> {
  const pages = await readPages(source);
  const { rows, consistentAt } = pages;
  let covered = pages.sites;
  let cursor = pages.watermark;
  let first: PullResponse | undefined;
  let last: PullResponse;
  do {
    last = await source.pull(cursor);
    first ??= last;
    covered = intersect(covered, last.sites);
    applySiteChanges(rows, last.changes, covered);
    cursor = last.nextCursor;
  } while (last.hasMore && cursor < consistentAt);
  keepSites(rows, covered);
  return { rows, sites: covered, cursor, consistentAt, first, last };
}

/** The rows of sites the user was granted, read from a snapshot of these sites only (see `SyncClient`). */
export async function readSitePages(
  source: SnapshotSource,
  sites: readonly string[],
): Promise<Pick<SnapshotPages, 'rows' | 'sites' | 'consistentAt'>> {
  const { rows, sites: wanted, consistentAt } = await readPages(source, sites);
  return { rows, sites: wanted, consistentAt };
}
