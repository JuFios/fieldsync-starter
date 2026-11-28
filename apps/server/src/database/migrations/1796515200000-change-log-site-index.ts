import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `change_log (site_id, version)` for the pull of a user who sees some sites: since every page is
 * filtered by the user's sites (F-07), a page of a site with few changes otherwise walks the primary
 * key over every other site's changes. Measured with EXPLAIN (ANALYZE, BUFFERS) on 1 000 000 log
 * entries over 100 sites (README, Indexes): the pull of a site without recent changes went from a
 * parallel sequential scan (35 ms) to an index scan (0.05 ms); for busy sites the planner keeps the
 * primary key. Built concurrently, outside a transaction, so writes go on (PostgreSQL 16, CREATE
 * INDEX, "Building Indexes Concurrently"); a build that failed leaves an invalid index, dropped first.
 */
export class ChangeLogSiteIndex1796515200000 implements MigrationInterface {
  name = 'ChangeLogSiteIndex1796515200000';
  transaction = false as const;

  async up(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX CONCURRENTLY IF EXISTS change_log_site_version_idx`);
    await q.query(`CREATE INDEX CONCURRENTLY change_log_site_version_idx ON change_log (site_id, version)`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX CONCURRENTLY IF EXISTS change_log_site_version_idx`);
  }
}
