import { EXPIRED_REASONS_SQL, EXPIRED_RESULTS_SQL } from '../../src/sync/gc.service';
import { PULL_PAGE_SQL } from '../../src/sync/pull.service';
import { SNAPSHOT_FIRST_PAGE_SQL, SNAPSHOT_NEXT_PAGE_SQL } from '../../src/sync/snapshot.service';
import { describeWithDb, useIntegration } from '../support/integration';

/** A plan node of EXPLAIN (FORMAT JSON), as far as these tests read it. */
interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
}

/** Every node of a plan, depth first. */
function nodesOf(plan: PlanNode): PlanNode[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodesOf)];
}

const site = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SITES = 100;
const LOG_ROWS = 200_000;
const ENTITIES = 60_000;
const KEPT_REJECTIONS = 200_000;
const YOUNG_RESULTS = 50_000;
const EXPIRING = 2_000;
const CLIENT = '20000000-0000-4000-8000-000000000001';
/** A site with live rows but no change in the log: the costliest pull without an index on the site. */
const QUIET = site(999);

/**
 * The indexes of the queries of pull, snapshot, access checks and the expiry of mutation results, on a
 * database big enough that a sequential scan is not the cheapest plan for them (on a small database
 * it often is, and rightly): 200 000 log entries over 100 sites, 60 000 entities, 10 000 users,
 * 252 000 mutation results. After ANALYZE, EXPLAIN (FORMAT
 * JSON) of each query, with the parameters the server passes, must name the index it is meant to
 * use. The timings behind the choice of these indexes are in the README (Indexes).
 */
describeWithDb('indexes of the access-control queries', () => {
  const ctx = useIntegration();

  beforeAll(async () => {
    await ctx.db.query(`
      INSERT INTO sites SELECT ('00000000-0000-4000-8000-' || lpad(s::text, 12, '0'))::uuid, 'S' || s
        FROM generate_series(1, ${SITES}) s;
      INSERT INTO sites VALUES ('${QUIET}', 'Quiet');
      INSERT INTO users SELECT ('10000000-0000-4000-8000-' || lpad(u::text, 12, '0'))::uuid, 'U' || u, 'technician',
             sha256(('token-' || u)::bytea)
        FROM generate_series(1, 10000) u;
      INSERT INTO user_sites SELECT ('10000000-0000-4000-8000-' || lpad(u::text, 12, '0'))::uuid,
             ('00000000-0000-4000-8000-' || lpad((1 + u % ${SITES})::text, 12, '0'))::uuid
        FROM generate_series(1, 10000) u;
      INSERT INTO entities (entity, id, site_id, data, deleted, version)
      SELECT CASE WHEN e % 3 = 0 THEN 'part' ELSE 'ticket' END, gen_random_uuid(),
             ('00000000-0000-4000-8000-' || lpad((1 + e % ${SITES})::text, 12, '0'))::uuid,
             jsonb_build_object('title', 't' || e, 'ticketId', gen_random_uuid()), false, e
        FROM generate_series(1, ${ENTITIES}) e;
      INSERT INTO entities (entity, id, site_id, data, deleted, version)
      SELECT 'ticket', gen_random_uuid(), '${QUIET}', jsonb_build_object('title', 'q' || e), false, e
        FROM generate_series(1, 100) e;
      INSERT INTO change_log (version, site_id, entity, entity_id, op, data, created_at)
      SELECT v, ('00000000-0000-4000-8000-' || lpad((1 + (v::bigint * 7919) % ${SITES})::text, 12, '0'))::uuid,
             'ticket', gen_random_uuid(), 'put', jsonb_build_object('title', 't' || v), now()
        FROM generate_series(1, ${LOG_ROWS}) v;
      UPDATE log_head SET version = ${LOG_ROWS};
      INSERT INTO clients (client_id, user_id, last_mutation_id)
      VALUES ('${CLIENT}', '10000000-0000-4000-8000-000000000001', ${KEPT_REJECTIONS + YOUNG_RESULTS + EXPIRING});
      -- Rejections whose reason the GC cleared long ago: kept for good, only ever more of them.
      INSERT INTO mutation_results (client_id, mutation_id, status, code, created_at)
      SELECT '${CLIENT}', m, 'rejected', 'NOT_FOUND', now() - interval '90 days' - m * interval '1 second'
        FROM generate_series(1, ${KEPT_REJECTIONS}) m;
      -- Within the retention, and a few just past it: half rejections, half mutations that changed nothing.
      INSERT INTO mutation_results (client_id, mutation_id, status, code, message, created_at)
      SELECT '${CLIENT}', m, CASE WHEN m % 2 = 0 THEN 'rejected' ELSE 'applied' END,
             CASE WHEN m % 2 = 0 THEN 'NOT_FOUND' END, CASE WHEN m % 2 = 0 THEN 'reason' END,
             CASE WHEN m > ${KEPT_REJECTIONS + YOUNG_RESULTS} THEN now() - interval '30 days' ELSE now() END
               - m * interval '1 millisecond'
        FROM generate_series(${KEPT_REJECTIONS + 1}, ${KEPT_REJECTIONS + YOUNG_RESULTS + EXPIRING}) m;
      ANALYZE;
    `);
  }, 120_000);

  async function plan(sql: string, params: unknown[]): Promise<PlanNode[]> {
    const { rows } = await ctx.db.query<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(
      `EXPLAIN (FORMAT JSON) ${sql}`,
      params,
    );
    const root = rows[0]?.['QUERY PLAN'][0]?.Plan;
    if (!root) throw new Error('EXPLAIN returned no plan');
    return nodesOf(root);
  }
  const indexes = (nodes: PlanNode[]) => nodes.map((n) => n['Index Name']).filter((n) => n !== undefined);
  const seqScans = (nodes: PlanNode[]) =>
    nodes.filter((n) => n['Node Type'] === 'Seq Scan' || n['Node Type'] === 'Parallel Seq Scan');

  it("reads the log of a site without recent changes through change_log_site_version_idx, not every site's changes", async () => {
    const nodes = await plan(PULL_PAGE_SQL, [0, LOG_ROWS, [QUIET], 501]);
    expect(seqScans(nodes)).toEqual([]);
    expect(indexes(nodes)).toContain('change_log_site_version_idx');
  });

  it.each([
    ['one busy site from the start', 0, [site(3)]],
    ['one busy site near the head', LOG_ROWS - 1_000, [site(3)]],
    ['ten sites', LOG_ROWS / 2, Array.from({ length: 10 }, (_, i) => site(i + 3))],
    ['every site (an admin)', LOG_ROWS / 2, Array.from({ length: SITES }, (_, i) => site(i + 1))],
  ])('reads a page of the log of %s through an index', async (_label, cursor, sites) => {
    const nodes = await plan(PULL_PAGE_SQL, [cursor, LOG_ROWS, sites, 501]);
    expect(seqScans(nodes)).toEqual([]);
    expect(indexes(nodes).some((n) => n === 'change_log_pkey' || n === 'change_log_site_version_idx')).toBe(true);
  });

  // On sites of some hundred rows the planner takes entities_site_idx with an incremental sort; the
  // snapshot index matters for large sites (README, Indexes). Either way no page reads the table.
  it('reads a snapshot of the sites granted to a user, first and later pages, through an index of the site', async () => {
    const first = await plan(SNAPSHOT_FIRST_PAGE_SQL, [[site(7)], 501]);
    const next = await plan(SNAPSHOT_NEXT_PAGE_SQL, [
      [site(7)],
      site(7),
      'ticket',
      '80000000-0000-4000-8000-000000000000',
      501,
    ]);
    for (const nodes of [first, next]) {
      expect(seqScans(nodes)).toEqual([]);
      expect(indexes(nodes).some((n) => n === 'entities_snapshot_idx' || n === 'entities_site_idx')).toBe(true);
    }
  });

  it('picks expired results and reasons through the partial index, not the kept rejections', async () => {
    const cutoff = new Date(Date.now() - 14 * 86_400_000);
    for (const sql of [EXPIRED_RESULTS_SQL, EXPIRED_REASONS_SQL]) {
      const nodes = await plan(sql, [cutoff, 5000]);
      expect(seqScans(nodes)).toEqual([]);
      expect(indexes(nodes)).toContain('mutation_results_expiring_idx');
    }
  });

  it('checks access through the primary keys and the token through its unique index', async () => {
    const user = '10000000-0000-4000-8000-000000000042';
    expect(indexes(await plan(`SELECT site_id FROM user_sites WHERE user_id = $1 ORDER BY site_id`, [user]))).toEqual([
      'user_sites_pkey',
    ]);
    const token = await plan(`SELECT id, role FROM users WHERE token_hash = $1`, [Buffer.alloc(32, 7)]);
    expect(indexes(token)).toEqual(['users_token_hash_key']);
    const row = await plan(`SELECT data, site_id, deleted FROM entities WHERE entity = $1 AND id = $2 FOR UPDATE`, [
      'ticket',
      '80000000-0000-4000-8000-000000000000',
    ]);
    expect(indexes(row)).toEqual(['entities_pkey']);
  });
});
