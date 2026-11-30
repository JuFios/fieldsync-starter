import { Logger } from '@nestjs/common';
import { Client } from 'pg';
import type { DataSource } from 'typeorm';

/**
 * Session-level advisory lock that serialises migration runs across processes (TypeORM takes no
 * lock of its own). Arbitrary constant, unique to this application.
 */
export const MIGRATION_LOCK_KEY = 7_302_118_440;

/**
 * How long a run waits for another run to finish before giving up. Generous, because a migration
 * may build an index concurrently; finite, so a stuck run cannot hang every later deploy silently.
 */
export const MIGRATION_LOCK_TIMEOUT_MS = 10 * 60_000;

/** First TCP keepalive probe on the idle lock connection; below common NAT and proxy idle timeouts. */
const LOCK_KEEPALIVE_DELAY_MS = 30_000;

/** SQLSTATE lock_not_available: lock_timeout expired. */
const LOCK_NOT_AVAILABLE = '55P03';

const logger = new Logger('Migrations');

const MIGRATIONS_HINT = 'the migrations table for duplicate entries and the schema for partial changes';

/** Names of the migrations not yet applied to the database, oldest first. */
export async function pendingMigrations(ds: DataSource): Promise<string[]> {
  const table = ds.options.migrationsTableName ?? 'migrations';
  const [found] = await ds.query<Array<{ present: boolean }>>(`SELECT to_regclass($1) IS NOT NULL AS present`, [table]);
  const present = found?.present === true;
  const applied = present
    ? new Set((await ds.query<Array<{ name: string }>>(`SELECT name FROM "${table}"`)).map((r) => r.name))
    : new Set<string>();
  return ds.migrations.map((m) => m.name ?? m.constructor.name).filter((name) => !applied.has(name));
}

/**
 * Applies pending migrations while holding {@link MIGRATION_LOCK_KEY}, so concurrent runs (several
 * replicas starting, a deploy racing a manual run) apply each migration exactly once. Returns the
 * names of the migrations this run applied.
 */
export async function runMigrations(ds: DataSource, opts: { lockTimeoutMs?: number } = {}): Promise<string[]> {
  return withMigrationLock(ds, opts, async () => {
    const applied = await ds.runMigrations({ transaction: 'each' });
    return applied.map((m) => m.name);
  });
}

/**
 * Reverts the last applied migration (by the order it was applied in), under the same lock as
 * {@link runMigrations}, and returns its name, or `null` when none is applied. A migration marked
 * `transaction = false` (an index built or dropped concurrently) is reverted without a transaction,
 * since TypeORM's `undoLastMigration` uses the mode it is given and ignores the migration's own;
 * any other is reverted in one transaction, so a failure leaves it applied. Fails, changing nothing,
 * when the last applied migration is not in this build (the database is newer than the code).
 */
export async function revertLastMigration(
  ds: DataSource,
  opts: { lockTimeoutMs?: number } = {},
): Promise<string | null> {
  return withMigrationLock(ds, opts, async () => {
    const table = ds.options.migrationsTableName ?? 'migrations';
    const [found] = await ds.query<Array<{ present: boolean }>>(`SELECT to_regclass($1) IS NOT NULL AS present`, [
      table,
    ]);
    if (found?.present !== true) return null;
    const [last] = await ds.query<Array<{ name: string }>>(`SELECT name FROM "${table}" ORDER BY id DESC LIMIT 1`);
    if (!last) return null;
    const migration = ds.migrations.find((m) => (m.name ?? m.constructor.name) === last.name);
    if (!migration) {
      throw new Error(
        `The last applied migration, ${last.name}, is not part of this build: revert it with the build that applied it.`,
      );
    }
    await ds.undoLastMigration({ transaction: migration.transaction === false ? 'none' : 'each' });
    return last.name;
  });
}

/**
 * Runs `fn` while holding {@link MIGRATION_LOCK_KEY}.
 *
 * The lock lives on a dedicated connection outside the pool: its session settings never reach the
 * application's connections, idle-session and statement timeouts are switched off for it (it sits
 * idle while the migrations run on other connections, and waiting for the lock is bounded by
 * `lockTimeoutMs` alone), TCP keepalive stops network middleboxes from dropping it, and closing it
 * at the end always releases the lock, even if unlocking failed.
 *
 * The lock connection is opened from the DataSource's url, so every connection setting (TLS
 * included) must be part of DATABASE_URL. Session-level locks need a direct connection to Postgres
 * (or a pooler in session mode); behind transaction pooling the lock would protect nothing.
 */
async function withMigrationLock<T>(
  ds: DataSource,
  opts: { lockTimeoutMs?: number },
  fn: () => Promise<T>,
): Promise<T> {
  const url = (ds.options as { url?: string }).url;
  if (!url) throw new Error('Migrations need a DataSource configured with a url');
  const lock = new Client({
    connectionString: url,
    application_name: 'fieldsync-migration-lock',
    keepAlive: true,
    keepAliveInitialDelayMillis: LOCK_KEEPALIVE_DELAY_MS,
  });
  let lost: Error | undefined;
  // Without a listener, a dropped connection would crash the process.
  lock.on('error', (err) => {
    lost = err;
  });
  try {
    await lock.connect();
    await acquireLock(lock, opts.lockTimeoutMs ?? MIGRATION_LOCK_TIMEOUT_MS);
    try {
      return await fn();
    } finally {
      await releaseLock(lock, () => lost);
    }
  } finally {
    await lock.end().catch(() => undefined);
  }
}

async function acquireLock(lock: Client, timeoutMs: number): Promise<void> {
  await lock.query(`SELECT set_config('lock_timeout', $1, false)`, [`${timeoutMs}ms`]);
  // A role or database statement_timeout would otherwise cut the wait short with a vaguer error.
  await lock.query(`SELECT set_config('statement_timeout', '0', false)`);
  // Postgres 14+ ends idle sessions after idle_session_timeout; this one is idle by design.
  await lock.query(
    `SELECT set_config('idle_session_timeout', '0', false) WHERE current_setting('server_version_num')::int >= 140000`,
  );
  try {
    await lock.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
  } catch (err) {
    if ((err as { code?: unknown }).code === LOCK_NOT_AVAILABLE) {
      throw new Error(
        `Another migration run has held the migration lock for more than ${timeoutMs} ms; ` +
          `check for a stuck "migrate" process (pg_locks, advisory lock ${MIGRATION_LOCK_KEY}).`,
      );
    }
    throw err;
  }
}

/**
 * Releases the lock without letting a failure replace the outcome of the migrations. A failure
 * here means the lock connection was lost while the migrations ran, so another run may have taken
 * the lock and run at the same time: that is reported loudly. Closing the connection afterwards
 * releases the lock in any case.
 */
async function releaseLock(lock: Client, lostError: () => Error | undefined): Promise<void> {
  try {
    const { rows } = await lock.query<{ released: boolean }>('SELECT pg_advisory_unlock($1) AS released', [
      MIGRATION_LOCK_KEY,
    ]);
    if (rows[0]?.released) return;
    logger.warn(
      'The migration lock was lost during the run (it was no longer held at the end); another migrate ' +
        `run may have applied migrations at the same time. Check ${MIGRATIONS_HINT}.`,
    );
  } catch (err) {
    const cause = lostError() ?? err;
    logger.warn(
      `The migration lock was lost during the run (${cause instanceof Error ? cause.message : String(cause)}); ` +
        `another migrate run may have applied migrations at the same time. Check ${MIGRATIONS_HINT}.`,
    );
  }
}
