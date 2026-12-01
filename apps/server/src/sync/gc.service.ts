import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Clock } from './clock';
import type { EnvironmentVariables } from '../config/config';
import { Db, onlyRow, type TxSql } from '../database/db';
import { withLogContext } from '../common/logging';

/**
 * Removes up to $2 results of applied mutations that changed nothing (no version) older than $1.
 * DELETE has no LIMIT (PostgreSQL 16, DELETE); the rows are picked by `ctid` in the same statement,
 * which the planner reads with a TID scan, where a join on the primary key read the whole table. The
 * pick reads `mutation_results_expiring_idx` in its own order, oldest first (README, Indexes). A row
 * updated meanwhile gets another ctid and is left for the next run.
 */
export const EXPIRED_RESULTS_SQL = `DELETE FROM mutation_results
 WHERE ctid = ANY (ARRAY(
   SELECT ctid FROM mutation_results
    WHERE version IS NULL AND status = 'applied' AND created_at < $1
    ORDER BY created_at LIMIT $2
 ))`;

/**
 * Clears the reason of up to $2 rejections older than $1, keeping their status and code; picked like
 * {@link EXPIRED_RESULTS_SQL}. A cleared one has no message, which takes it out of the partial
 * index, so no run reads it again.
 */
export const EXPIRED_REASONS_SQL = `UPDATE mutation_results SET message = NULL, details = NULL, sites = NULL
 WHERE ctid = ANY (ARRAY(
   SELECT ctid FROM mutation_results
    WHERE version IS NULL AND status = 'rejected' AND message IS NOT NULL AND created_at < $1
    ORDER BY created_at LIMIT $2
 ))`;

/** Name of the change-log GC interval in the SchedulerRegistry. */
export const GC_INTERVAL_NAME = 'changelog-gc';

/** What one GC run removed, and the floor of the log after it. */
export interface GcRun {
  /** Change-log entries removed. */
  log: number;
  /** Mutation results removed. */
  results: number;
  /** Rejections whose reason was cleared: their status and code are kept for good. */
  pruned: number;
  /** The floor of the log after the run (as read when no batch ran): pulls with a cursor below it are reset. */
  floor: number;
  /**
   * True when this run did nothing: another GC (in this process or another instance) held the log,
   * or the application is shutting down (then `floor` is 0, not read).
   */
  skipped: boolean;
}

interface Batch {
  log: number;
  results: number;
  floor: number;
  /** More of the log may be collectable: the batch was full and reached no change younger than the cutoff. */
  more: boolean;
}

/**
 * The change-log GC. It removes the log in prefixes, by version: the oldest changes first, and never
 * a change while an older one is kept, so `log_floor` (the highest removed version) is exact and a
 * pull below it is answered 410 RESET_REQUIRED. A change's `created_at` is its mutation's clock
 * reading, taken before the commit, so it does not grow with the version; the prefix stops at the
 * first change younger than the cutoff.
 *
 * Each batch is its own short transaction that locks the `log_floor` row with SKIP LOCKED: a second
 * GC, in this process or on another instance, finds it taken and stops instead of waiting or
 * removing the same rows. In the same transaction the batch removes the results of applied mutations
 * whose versions it removes (a client that could still need them is behind the floor and is reset),
 * then raises the floor. Results of applied mutations that changed nothing (no version) are removed
 * by age, after `MUTATION_RESULT_RETENTION_SECONDS`; rejections then lose their reason (message,
 * details, sites) but keep their status and code for good, so a copy of a rejected mutation is
 * answered "rejected" however late it comes, like tombstones keep a deleted id taken.
 *
 * Tombstones (deleted entities: key, site and version, no data) are kept for good: a deleted id is
 * never taken again, so a command a client queued offline for the deleted entity can never reach a
 * new one created under the same id, however long the client was away.
 */
@Injectable()
export class GcService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GcService.name);
  /** The run in progress, if any: intervals do not wait for a run to finish (NestJS task scheduling). */
  private running: Promise<GcRun> | undefined;
  private stopping = false;

  constructor(
    private readonly db: Db,
    private readonly config: ConfigService<EnvironmentVariables, true>,
    private readonly clock: Clock,
    private readonly scheduler: SchedulerRegistry,
  ) {}

  /**
   * Registers the GC as a dynamic interval (its period comes from the configuration, which the
   * static `@Interval()` decorator cannot read). The schedule module clears it on shutdown.
   */
  onModuleInit(): void {
    const timer = setInterval(
      () => {
        // A run that takes longer than the interval is not started twice, and none starts on shutdown.
        if (this.running || this.stopping) return;
        // Every record of the run says it is the GC's.
        void withLogContext({ task: 'gc' }, () =>
          this.collect().catch((err: unknown) => this.logger.error({ event: 'gc.failed', err }, 'A GC run failed')),
        );
      },
      this.config.get('GC_INTERVAL_MS', { infer: true }),
    );
    this.scheduler.addInterval(GC_INTERVAL_NAME, timer);
  }

  /**
   * Stops the GC between two batches and waits for the batch in progress, before the database pool
   * closes (it closes in `onApplicationShutdown`, after this hook; NestJS lifecycle events).
   */
  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    await this.running?.catch(() => undefined);
  }

  /**
   * Removes what is older than the retentions, batch by batch, until nothing collectable is left or
   * the application shuts down. A call while a run is in progress joins that run.
   */
  collect(): Promise<GcRun> {
    if (!this.running) {
      this.running = this.run().finally(() => {
        this.running = undefined;
      });
    }
    return this.running;
  }

  private async run(): Promise<GcRun> {
    // No query once the application shuts down: the pool closes after onModuleDestroy.
    if (this.stopping) return { log: 0, results: 0, pruned: 0, floor: 0, skipped: true };
    // The cutoffs come from the same clock that stamps created_at, see Clock.
    const now = this.clock.now().getTime();
    const logCutoff = new Date(now - this.config.get('CHANGELOG_RETENTION_SECONDS', { infer: true }) * 1000);
    const resultCutoff = new Date(now - this.config.get('MUTATION_RESULT_RETENTION_SECONDS', { infer: true }) * 1000);
    const size = this.config.get('GC_BATCH_SIZE', { infer: true });

    const total: GcRun = { log: 0, results: 0, pruned: 0, floor: await this.floor(), skipped: false };
    for (;;) {
      if (this.stopping) return total;
      const batch = await this.db.tx((c) => this.batch(c, logCutoff, size));
      if (batch === undefined) return { ...total, skipped: true };
      total.log += batch.log;
      total.results += batch.results;
      total.floor = batch.floor;
      if (!batch.more) break;
    }
    // Results below the floor from before this GC ran (a database the original GC pruned).
    for (;;) {
      if (this.stopping) return total;
      const removed = await this.appliedResultsBelowFloor(total.floor, size);
      total.results += removed;
      if (removed < size) break;
    }
    for (;;) {
      if (this.stopping) return total;
      const removed = await this.expiredResults(resultCutoff, size);
      total.results += removed;
      if (removed < size) break;
    }
    for (;;) {
      if (this.stopping) return total;
      const pruned = await this.expiredReasons(resultCutoff, size);
      total.pruned += pruned;
      if (pruned < size) break;
    }
    if (total.log + total.results + total.pruned > 0) {
      this.logger.log(
        {
          event: 'gc.collected',
          entries: total.log,
          results: total.results,
          pruned: total.pruned,
          floor: total.floor,
        },
        'The GC collected change-log entries and mutation results, and cleared the reasons of expired rejections',
      );
    }
    return total;
  }

  /**
   * One prefix of at most `size` versions after the floor, cut before the first change younger than
   * the cutoff. Returns undefined when another GC holds the floor.
   */
  private async batch(c: TxSql, cutoff: Date, size: number): Promise<Batch | undefined> {
    const locked = await c.query<{ version: string }>(
      `SELECT version FROM log_floor WHERE id = 1 FOR UPDATE SKIP LOCKED`,
    );
    const [lockedFloor] = locked.rows;
    if (!lockedFloor) return undefined;
    const floor = Number(lockedFloor.version);

    // The next `size` versions; the batch ends before the first one at or after the cutoff.
    const upcoming = await c.query<{ stop: string | null; full: boolean; young: boolean }>(
      `WITH next AS (
         SELECT version, created_at FROM change_log WHERE version > $1 ORDER BY version LIMIT $3
       )
       SELECT coalesce((SELECT min(version) - 1 FROM next WHERE created_at >= $2), (SELECT max(version) FROM next)) AS stop,
              (SELECT count(*) FROM next) = $3 AS full,
              EXISTS (SELECT 1 FROM next WHERE created_at >= $2) AS young`,
      [floor, cutoff, size],
    );
    const next = onlyRow(upcoming, 'the next GC batch');
    const stop = next.stop === null ? floor : Number(next.stop);
    if (stop <= floor) return { log: 0, results: 0, floor, more: false };

    // One statement: its data-modifying CTEs all run to completion on one snapshot (PostgreSQL 16, 7.8.4).
    const removed = await c.query<{ log: string; results: string }>(
      `WITH log AS (
         DELETE FROM change_log WHERE version > $1 AND version <= $2 RETURNING 1
       ),
       results AS (
         DELETE FROM mutation_results WHERE status = 'applied' AND version > $1 AND version <= $2 RETURNING 1
       ),
       floor AS (
         UPDATE log_floor SET version = $2 WHERE id = 1
       )
       SELECT (SELECT count(*) FROM log) AS log, (SELECT count(*) FROM results) AS results`,
      [floor, stop],
    );
    const r = onlyRow(removed, 'a GC batch');
    return {
      log: Number(r.log),
      results: Number(r.results),
      floor: stop,
      more: next.full && !next.young,
    };
  }

  private async floor(): Promise<number> {
    return Number(
      onlyRow(await this.db.query<{ version: string }>(`SELECT version FROM log_floor WHERE id = 1`), 'the log floor')
        .version,
    );
  }

  /**
   * Up to `size` results of applied mutations at or below `floor`: rows a batch never covered because
   * their changes were gone before the floor existed. Picked by `ctid` like {@link expiredResults};
   * through the partial index on `version` the check is cheap once none are left.
   */
  private async appliedResultsBelowFloor(floor: number, size: number): Promise<number> {
    const { rowCount } = await this.db.query(
      `DELETE FROM mutation_results WHERE ctid = ANY (ARRAY(
         SELECT ctid FROM mutation_results WHERE status = 'applied' AND version <= $1 LIMIT $2
       ))`,
      [floor, size],
    );
    return rowCount;
  }

  /** See {@link EXPIRED_RESULTS_SQL}. */
  private async expiredResults(cutoff: Date, size: number): Promise<number> {
    return (await this.db.query(EXPIRED_RESULTS_SQL, [cutoff, size])).rowCount;
  }

  /** See {@link EXPIRED_REASONS_SQL}. */
  private async expiredReasons(cutoff: Date, size: number): Promise<number> {
    return (await this.db.query(EXPIRED_REASONS_SQL, [cutoff, size])).rowCount;
  }
}
