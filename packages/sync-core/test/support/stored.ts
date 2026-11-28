import { asLastMutationId, asMutationId, asVersion, type MemoryStorage, type Row } from '../../src';

/** The site most tests put their rows in. */
export const TEST_SITE = '33333333-3333-4333-8333-333333333333';

/**
 * Puts a state into a memory storage, as a client that synced before left it: a cursor, the sites
 * its rows cover (by default {@link TEST_SITE} and the sites of the rows), the last handled mutation
 * id and the server's rows. MemoryStorage applies a commit before it returns, so a client created
 * right after loads this state.
 */
export function storeState(
  storage: MemoryStorage,
  state: { cursor: number; lastMutationId: number; base: Record<string, Row>; sites?: readonly string[] },
): void {
  const rowSites = Object.values(state.base).map((row) => String(row.siteId));
  const sites = state.sites ?? [...new Set([TEST_SITE, ...rowSites])].sort();
  void storage.commit({
    meta: {
      sites,
      cursor: asVersion(state.cursor),
      lastMutationId: asLastMutationId(state.lastMutationId),
      nextMutationIdAtLeast: asMutationId(state.lastMutationId + 1),
    },
    base: { put: Object.entries(state.base) },
  });
}
