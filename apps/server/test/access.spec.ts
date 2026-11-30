import { accessibleSites } from '../src/access/access';

const SITE_A = '00000000-0000-4000-8000-0000000000a1';
const SITE_B = '00000000-0000-4000-8000-0000000000b1';
const TECH = { id: 'u1', role: 'technician' as const };
const ADMIN = { id: 'u0', role: 'admin' as const };

/**
 * Write access is no longer checked against a mutation's arguments: it is checked on the stored rows
 * inside the mutation's transaction (F-08), which `write-access.spec.ts` tests on Postgres.
 *
 * Answers the two queries access.ts makes from an in-memory table, keyed by the user id it is given,
 * and fails on anything else so the test notices when the queries change.
 */
function fakeDb(allSites: string[], assigned: Record<string, string[]>) {
  return {
    query: (sql: string, params: unknown[] = []) => {
      if (/FROM user_sites WHERE user_id = \$1/.test(sql)) {
        return Promise.resolve({ rows: (assigned[params[0] as string] ?? []).map((site_id) => ({ site_id })) });
      }
      if (/FROM sites/.test(sql)) return Promise.resolve({ rows: allSites.map((id) => ({ id })) });
      return Promise.reject(new Error(`unexpected query: ${sql}`));
    },
  } as never;
}

const db = fakeDb([SITE_A, SITE_B], { [TECH.id]: [SITE_A] });

describe('accessibleSites', () => {
  it('returns only the sites assigned to a technician', async () => {
    await expect(accessibleSites(db, TECH)).resolves.toEqual([SITE_A]);
  });

  it('returns every site to an admin', async () => {
    await expect(accessibleSites(db, ADMIN)).resolves.toEqual([SITE_A, SITE_B]);
  });
});
