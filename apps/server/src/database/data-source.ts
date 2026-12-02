import { Logger } from '@nestjs/common';
import { DataSource, type DataSourceOptions } from 'typeorm';
import type { AppConfig } from '../config';
import { SafeTypeOrmLogger } from './logger';
import { MIGRATIONS } from './migrations';

export const MIGRATIONS_TABLE = 'schema_migrations';

export interface DataSourceSettings {
  url: string;
  poolSize: number;
  /** Shown in pg_stat_activity, e.g. "fieldsync-server". */
  applicationName: string;
  /** Overrides the migration list (tests). */
  migrations?: Array<new () => unknown>;
  /**
   * Timeouts of every connection of the pool, in ms (node-postgres connection parameters). One left
   * out keeps the database's default.
   */
  sessionSettings?: {
    lock_timeout: number;
    statement_timeout?: number;
    idle_in_transaction_session_timeout: number;
  };
}

/** Who opens the DataSource: the server, or the migration command (`npm run migrate`). */
export type DataSourceRole = 'server' | 'migrate';

/**
 * The DataSource settings of the server or the migration command, from the validated configuration.
 *
 * The server gets a pool of DB_POOL_MAX connections, the migration command one connection. The
 * database timeouts are session settings of each connection, sent when it connects (node-postgres
 * connection parameters; PostgreSQL advises against setting them in postgresql.conf for all
 * sessions). The migration command takes lock_timeout and idle_in_transaction_session_timeout but
 * not statement_timeout:
 * - An index built concurrently or a constraint validated on a large table runs far longer than any
 *   request may.
 * - DDL that needs an ACCESS EXCLUSIVE lock (ADD COLUMN, ADD or DROP CONSTRAINT) waits behind any
 *   other client's transaction on the table, and Postgres queues every later request to the table
 *   behind it: without lock_timeout the server's requests would fail with 503 for as long as that
 *   transaction lasts. With it the migration fails with "canceling statement due to lock timeout"
 *   and is run again later; every migration may be run again after a failure part way.
 * - An index built concurrently also waits for every older transaction in the database, and that
 *   wait is a lock wait: behind a long transaction it fails the same way, and the next run drops
 *   the invalid index it left and builds it again.
 */
export function dataSourceSettings(config: AppConfig, role: DataSourceRole): DataSourceSettings {
  return {
    url: config.DATABASE_URL,
    poolSize: role === 'server' ? config.DB_POOL_MAX : 1,
    applicationName: `fieldsync-${role}`,
    sessionSettings: {
      lock_timeout: config.DB_LOCK_TIMEOUT_MS,
      ...(role === 'server' ? { statement_timeout: config.DB_STATEMENT_TIMEOUT_MS } : {}),
      idle_in_transaction_session_timeout: config.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS,
    },
  };
}

/**
 * The one place that configures TypeORM, for the server's `Db`, the migration command and the
 * tests. No entities: queries are SQL (see the README decision record); TypeORM provides
 * the pool, transactions and migrations.
 */
export function dataSourceOptions(settings: DataSourceSettings): DataSourceOptions {
  const logger = new Logger('Database');
  return {
    type: 'postgres',
    url: settings.url,
    applicationName: settings.applicationName,
    poolSize: settings.poolSize,
    // Idle pooled connections can be closed by Postgres at any time; log it instead of crashing.
    poolErrorHandler: (err: Error) =>
      logger.warn({ event: 'db.idle_connection_failed', error: err.message }, 'An idle database connection failed'),
    entities: [],
    synchronize: false,
    migrationsRun: false,
    migrations: settings.migrations ?? MIGRATIONS,
    migrationsTableName: MIGRATIONS_TABLE,
    // Each migration in its own transaction, so a migration can opt out (`transaction = false`),
    // which CREATE INDEX CONCURRENTLY requires.
    migrationsTransactionMode: 'each',
    logger: new SafeTypeOrmLogger(logger),
    ...(settings.sessionSettings ? { extra: { ...settings.sessionSettings } } : {}),
    logging: ['error', 'warn', 'migration'],
  };
}

/**
 * A DataSource, not yet initialized. Whoever creates it opens it (`initialize`, once: a process that
 * cannot reach its database fails at once with the driver's error, and the process manager restarts
 * it) and closes it (`destroy`).
 */
export function createDataSource(settings: DataSourceSettings): DataSource {
  return new DataSource(dataSourceOptions(settings));
}
