import type { TypeOrmModuleAsyncOptions } from '@nestjs/typeorm';
import type { ServerConfig } from '../config/config';
import { ConfigService } from '@nestjs/config';
import { dataSourceOptions } from './data-source';

/** Who opens the DataSource: the server, or the migration command (`npm run migrate`). */
export type DataSourceRole = 'server' | 'migrate';

/**
 * `TypeOrmModule.forRootAsync` options from the validated configuration. The module's own
 * connection retries are switched off: by default it retries any error, a wrong password
 * included, 9 times 3 s apart. A process that cannot reach its database fails at once with the
 * driver's error, and the process manager (compose `restart`, an orchestrator) restarts it.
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
export function typeOrmOptions(role: DataSourceRole): TypeOrmModuleAsyncOptions {
  return {
    inject: [ConfigService],
    useFactory: (config: ServerConfig) => ({
      ...dataSourceOptions({
        url: config.get('DATABASE_URL', { infer: true }),
        poolSize: role === 'server' ? config.get('DB_POOL_MAX', { infer: true }) : 1,
        applicationName: `fieldsync-${role}`,
        sessionSettings: {
          lock_timeout: config.get('DB_LOCK_TIMEOUT_MS', { infer: true }),
          ...(role === 'server' ? { statement_timeout: config.get('DB_STATEMENT_TIMEOUT_MS', { infer: true }) } : {}),
          idle_in_transaction_session_timeout: config.get('DB_IDLE_IN_TRANSACTION_TIMEOUT_MS', { infer: true }),
        },
      }),
      toRetry: () => false,
    }),
  };
}
