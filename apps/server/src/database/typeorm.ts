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
 * The server gets a pool of DB_POOL_MAX connections, each with the database timeouts as session
 * settings, sent when it connects (node-postgres connection parameters; PostgreSQL advises against
 * setting them in postgresql.conf for all sessions). The migration command gets one connection
 * without them: an index built concurrently or a constraint validated on a large table runs far
 * longer than any request may, and its waits for older transactions are lock waits too.
 */
export function typeOrmOptions(role: DataSourceRole): TypeOrmModuleAsyncOptions {
  return {
    inject: [ConfigService],
    useFactory: (config: ServerConfig) => ({
      ...dataSourceOptions({
        url: config.get('DATABASE_URL', { infer: true }),
        poolSize: role === 'server' ? config.get('DB_POOL_MAX', { infer: true }) : 1,
        applicationName: `fieldsync-${role}`,
        ...(role === 'server'
          ? {
              sessionSettings: {
                lock_timeout: config.get('DB_LOCK_TIMEOUT_MS', { infer: true }),
                statement_timeout: config.get('DB_STATEMENT_TIMEOUT_MS', { infer: true }),
                idle_in_transaction_session_timeout: config.get('DB_IDLE_IN_TRANSACTION_TIMEOUT_MS', { infer: true }),
              },
            }
          : {}),
      }),
      toRetry: () => false,
    }),
  };
}
