import { Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import type { DataSource, QueryRunner } from 'typeorm';
import { AppConfig } from './config';
import { createDataSource, dataSourceSettings } from './database/data-source';
import { pendingMigrations } from './database/migrator';
import { seedDemo } from './seed';

export interface SqlResult<T> {
  rows: T[];
  /** Rows returned, or rows changed by INSERT/UPDATE/DELETE. */
  rowCount: number;
}

/**
 * The row of a statement that returns exactly one by construction (an aggregate, the one row of the
 * log's head and floor, a row the same transaction has just written): none means a broken invariant,
 * reported as such instead of a TypeError further on.
 */
export function onlyRow<T>(result: SqlResult<T>, what: string): T {
  const row = result.rows[0];
  if (row === undefined) throw new Error(`${what}: the statement returned no row`);
  return row;
}

/**
 * Runs one SQL statement with positional parameters. Implemented by {@link Db} (a pooled
 * connection per statement) and by the transaction handle {@link Db.tx} passes to its callback.
 * The result has the same shape for every statement type.
 */
export interface Sql {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<SqlResult<T>>;
}

/** How {@link Db.tx} starts its transaction; the default is READ COMMITTED, read-write. */
export interface TxOptions {
  /** REPEATABLE READ: every statement sees the snapshot of the first one (PostgreSQL 13.2.2). */
  isolation?: 'REPEATABLE READ';
  /** The transaction may not write (SET TRANSACTION READ ONLY). */
  readOnly?: boolean;
}

/** The handle {@link Db.tx} passes to its callback: statements in the transaction, and savepoints. */
export interface TxSql extends Sql {
  /**
   * Runs `fn` inside a savepoint of the transaction: releases it when `fn` resolves; when `fn` throws,
   * rolls back to it (undoing `fn`'s statements and releasing the locks they took, PostgreSQL
   * 13.3.2) and rethrows, leaving the transaction usable. If rolling back to the savepoint fails
   * (the connection is gone), a {@link SavepointRollbackError} is thrown instead.
   */
  savepoint<T>(fn: () => Promise<T>): Promise<T>;
}

/**
 * Rolling back to a savepoint failed. Its `cause` is that failure (typically a lost connection, so
 * the transient-error check sees it); `original` is the error that made the rollback necessary.
 */
export class SavepointRollbackError extends Error {
  constructor(
    readonly original: unknown,
    rollbackError: unknown,
  ) {
    super(`Rollback to savepoint failed after "${messageOf(original)}": ${messageOf(rollbackError)}`, {
      cause: rollbackError,
    });
    this.name = 'SavepointRollbackError';
  }
}

async function run<T>(runner: QueryRunner, sql: string, params?: unknown[]): Promise<SqlResult<T>> {
  // The structured result avoids TypeORM's raw shape, which is [rows, count] for UPDATE/DELETE.
  const result = await runner.query(sql, params, true);
  const rows = (result.records ?? []) as T[];
  return { rows, rowCount: result.affected ?? rows.length };
}

/**
 * A nested transaction of TypeORM's QueryRunner is a savepoint: inside a transaction,
 * `startTransaction` issues `SAVEPOINT typeorm_<depth>`, `commitTransaction` releases it and
 * `rollbackTransaction` rolls back to it (TypeORM 0.3, PostgresQueryRunner).
 */
async function savepoint<T>(runner: QueryRunner, fn: () => Promise<T>): Promise<T> {
  await runner.startTransaction();
  let result: T;
  try {
    result = await fn();
  } catch (err) {
    try {
      await runner.rollbackTransaction();
    } catch (rollbackErr) {
      throw new SavepointRollbackError(err, rollbackErr);
    }
    throw err;
  }
  await runner.commitTransaction();
  return result;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The server's SQL access over its TypeORM DataSource, which it creates, opens on startup and
 * closes on shutdown. On startup it refuses an out-of-date schema and seeds the demo data if
 * configured.
 */
@Injectable()
export class Db implements Sql, OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(Db.name);
  readonly dataSource: DataSource;

  constructor(private readonly config: AppConfig) {
    this.dataSource = createDataSource(dataSourceSettings(config, 'server'));
  }

  /**
   * Opens the pool, once: a database that cannot be reached fails the startup at once. A startup
   * that fails after it (an out-of-date schema) closes the pool again.
   */
  async onModuleInit(): Promise<void> {
    await this.dataSource.initialize();
    try {
      const pending = await pendingMigrations(this.dataSource);
      if (pending.length > 0) {
        throw new Error(
          `The database schema is not up to date (pending migrations: ${pending.join(', ')}). ` +
            `Run "npm run migrate" before starting the server.`,
        );
      }
      if (this.config.SEED_DEMO) {
        // Loud on purpose: the demo users' tokens are published in the README, so anyone who reaches
        // this server can sign in as them.
        this.logger.warn(
          { event: 'seed.demo' },
          'SEED_DEMO is on: demo users with well-known tokens exist. Never use it in production.',
        );
        await seedDemo(this);
      }
    } catch (err) {
      await this.dataSource.destroy().catch(() => undefined);
      throw err;
    }
  }

  /**
   * Closes the pool in the last lifecycle hook, after every `onModuleDestroy` (the streams have
   * ended, the GC has stopped) and after the HTTP server has closed (NestJS lifecycle events).
   */
  async onApplicationShutdown(): Promise<void> {
    if (this.dataSource.isInitialized) await this.dataSource.destroy();
  }

  async query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<SqlResult<T>> {
    const runner = this.dataSource.createQueryRunner();
    try {
      return await run<T>(runner, sql, params);
    } finally {
      await runner.release();
    }
  }

  /**
   * Runs `fn` in a transaction on one connection: commits when it resolves, rolls back when it
   * throws and rethrows its error. If the rollback itself fails (typically because the connection
   * is gone), that failure is logged and the original error still reaches the caller. Connections
   * that broke are not returned to the pool (TypeORM and pg-pool discard them).
   */
  async tx<T>(fn: (sql: TxSql) => Promise<T>, options: TxOptions = {}): Promise<T> {
    const runner = this.dataSource.createQueryRunner();
    try {
      await runner.connect();
      await runner.startTransaction(options.isolation);
      if (options.readOnly) await runner.query('SET TRANSACTION READ ONLY');
      try {
        const result = await fn({
          query: (sql, params) => run(runner, sql, params),
          savepoint: (inner) => savepoint(runner, inner),
        });
        await runner.commitTransaction();
        return result;
      } catch (err) {
        await this.rollbackAfter(runner, err);
        throw err;
      }
    } finally {
      await runner.release();
    }
  }

  private async rollbackAfter(runner: QueryRunner, cause: unknown): Promise<void> {
    if (runner.isReleased || !runner.isTransactionActive) return;
    try {
      await runner.rollbackTransaction();
    } catch (err) {
      this.logger.warn(
        { event: 'db.rollback_failed', cause: messageOf(cause), error: messageOf(err) },
        'A rollback failed after an error',
      );
    }
  }
}
