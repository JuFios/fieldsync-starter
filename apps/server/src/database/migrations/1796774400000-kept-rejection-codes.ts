import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Rejections outlive their reason. Past `MUTATION_RESULT_RETENTION_SECONDS` the GC no longer deletes
 * the result of a rejected mutation: it clears the message, the details and the sites and keeps the
 * status and the code, so a copy that arrives however late is still answered "rejected" (see
 * `PushService`). Results of applied mutations without a version are still deleted.
 *
 * - The check of a result's outcome allows a rejection without a message. Added `NOT VALID` and
 *   validated after, so the table is not locked against writes while its rows are checked
 *   (PostgreSQL 16, ALTER TABLE, Notes).
 * - The GC finds what is left to expire through a partial index of exactly those rows: kept
 *   rejections would otherwise pile up in an index of every result's age and be read again by every
 *   run. It replaces `mutation_results_created_idx`, which nothing else reads. Built concurrently,
 *   outside a transaction, so writes go on.
 *
 * Reverting deletes the kept rejections without a message: the old check refuses them.
 */
export class KeptRejectionCodes1796774400000 implements MigrationInterface {
  name = 'KeptRejectionCodes1796774400000';
  transaction = false as const;

  async up(q: QueryRunner): Promise<void> {
    // Each statement may be run again after a failure part way.
    await q.query(`ALTER TABLE mutation_results DROP CONSTRAINT IF EXISTS mutation_results_outcome_check`);
    await q.query(
      `ALTER TABLE mutation_results ADD CONSTRAINT mutation_results_outcome_check
         CHECK ((status = 'rejected') = (code IS NOT NULL) AND (status = 'rejected' OR message IS NULL)) NOT VALID`,
    );
    await q.query(`ALTER TABLE mutation_results VALIDATE CONSTRAINT mutation_results_outcome_check`);
    await q.query(`ALTER TABLE mutation_results DROP CONSTRAINT IF EXISTS mutation_results_rejection_check`);
    await q.query(`DROP INDEX CONCURRENTLY IF EXISTS mutation_results_expiring_idx`);
    await q.query(
      `CREATE INDEX CONCURRENTLY mutation_results_expiring_idx ON mutation_results (created_at)
        WHERE version IS NULL AND (status = 'applied' OR message IS NOT NULL)`,
    );
    await q.query(`DROP INDEX CONCURRENTLY IF EXISTS mutation_results_created_idx`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX CONCURRENTLY IF EXISTS mutation_results_created_idx`);
    await q.query(`CREATE INDEX CONCURRENTLY mutation_results_created_idx ON mutation_results (created_at)`);
    await q.query(`DROP INDEX CONCURRENTLY IF EXISTS mutation_results_expiring_idx`);
    await q.query(`DELETE FROM mutation_results WHERE status = 'rejected' AND message IS NULL`);
    await q.query(`ALTER TABLE mutation_results DROP CONSTRAINT IF EXISTS mutation_results_rejection_check`);
    await q.query(
      `ALTER TABLE mutation_results ADD CONSTRAINT mutation_results_rejection_check
         CHECK ((status = 'rejected') = (code IS NOT NULL AND message IS NOT NULL)) NOT VALID`,
    );
    await q.query(`ALTER TABLE mutation_results VALIDATE CONSTRAINT mutation_results_rejection_check`);
    await q.query(`ALTER TABLE mutation_results DROP CONSTRAINT IF EXISTS mutation_results_outcome_check`);
  }
}
