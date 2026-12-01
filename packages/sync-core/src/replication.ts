import type { PullResponse, Row } from './types';

/**
 * How pages of the server's log and snapshots change the rows a client holds, for the sites it
 * replicates (partial replication, task 3.3.4). Pure functions over maps of `entity/id` keys.
 */

/** The site of a stored row (every ticket and part names its own). */
export function siteOfRow(row: Row): string | undefined {
  return typeof row.siteId === 'string' ? row.siteId : undefined;
}

/** What a page does to the rows it touches: the row each key ends as, or null when it is deleted. */
export type RowEffect = Map<string, Row | null>;

/**
 * What a pull page leaves of the client's rows. First every row of a site the page no longer lists
 * (its access was revoked, or it is a row of a site the client should never have had), then the
 * page's changes in the log's order, for the sites whose rows the client holds (`loaded`): a site
 * granted but not loaded yet comes with a snapshot of its own. One map, so that a row the purge
 * removes and the page writes again (a ticket moved to another site of the user) ends as the page
 * says; the storages refuse a change that puts and deletes one row, and a map cannot have both.
 */
export function pageEffect(
  base: ReadonlyMap<string, Row>,
  page: Pick<PullResponse, 'changes' | 'sites'>,
  loaded: ReadonlySet<string>,
): RowEffect {
  const live = new Set(page.sites);
  const effect: RowEffect = new Map();
  for (const [key, row] of base) {
    const site = siteOfRow(row);
    if (site === undefined || !live.has(site)) effect.set(key, null);
  }
  for (const change of page.changes) {
    if (!loaded.has(change.siteId) || !live.has(change.siteId)) continue;
    effect.set(`${change.entity}/${change.id}`, change.op === 'put' && change.data ? change.data : null);
  }
  return effect;
}

/** An effect as the storage takes it: rows to put and keys to delete, never one key in both. */
export function storageChangeOf(effect: RowEffect): { put: Array<[string, Row]>; delete: string[] } {
  const put: Array<[string, Row]> = [];
  const removed: string[] = [];
  for (const [key, row] of effect) {
    if (row) put.push([key, row]);
    else removed.push(key);
  }
  return { put, delete: removed };
}

export function applyEffect(state: Map<string, Row>, effect: RowEffect): void {
  for (const [key, row] of effect) {
    if (row) state.set(key, row);
    else state.delete(key);
  }
}

/** Applies a page's changes of the given sites to rows being loaded, in the log's order. */
export function applySiteChanges(
  state: Map<string, Row>,
  changes: PullResponse['changes'],
  sites: ReadonlySet<string>,
): void {
  for (const change of changes) {
    if (!sites.has(change.siteId)) continue;
    const key = `${change.entity}/${change.id}`;
    if (change.op === 'put' && change.data) state.set(key, change.data);
    else state.delete(key);
  }
}

/** Removes the rows whose site is not in `sites`. */
export function keepSites(state: Map<string, Row>, sites: ReadonlySet<string>): void {
  for (const [key, row] of state) {
    const site = siteOfRow(row);
    if (site === undefined || !sites.has(site)) state.delete(key);
  }
}

/** The sites the client knew of (those it replicates and those of its rows) that `live` no longer lists. */
export function lostSites(
  replicated: ReadonlySet<string>,
  base: ReadonlyMap<string, Row>,
  live: readonly string[],
): Set<string> {
  const known = new Set(replicated);
  for (const row of base.values()) {
    const site = siteOfRow(row);
    if (site !== undefined) known.add(site);
  }
  const stays = new Set(live);
  return new Set([...known].filter((site) => !stays.has(site)));
}

export function intersect(a: ReadonlySet<string>, b: readonly string[]): Set<string> {
  const keep = new Set(b);
  return new Set([...a].filter((s) => keep.has(s)));
}

export function sorted(sites: Iterable<string>): string[] {
  return [...sites].sort();
}
