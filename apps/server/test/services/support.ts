import type { DataSource } from 'typeorm';
import type { AppConfig } from '../../src/config';
import type { Db } from '../../src/db';
import { Metrics } from '../../src/metrics';
import type { SqlResult, TxOptions } from '../../src/db';

/** A `Db` double: `query` and `tx` are Jest mocks; `tx` runs its callback with `inTx` as the handle. */
export function mockDb() {
  const inTx = {
    query: jest.fn<Promise<SqlResult<unknown>>, [string, unknown[]?]>(),
    /** Runs the callback directly, like a savepoint that is released or rolled back around it. */
    savepoint: jest.fn(<T>(fn: () => Promise<T>) => fn()),
  };
  return {
    query: jest.fn<Promise<SqlResult<unknown>>, [string, unknown[]?]>(),
    tx: jest.fn(<T>(fn: (sql: typeof inTx) => Promise<T>, _options?: TxOptions) => fn(inTx)),
    inTx,
  };
}

export type MockDb = ReturnType<typeof mockDb>;

export function result<T>(rows: T[], rowCount = rows.length): SqlResult<T> {
  return { rows, rowCount };
}

/** Settings for a service under test: only the ones it reads. */
export function testConfig(values: Partial<Record<keyof AppConfig, unknown>>): AppConfig {
  return values as AppConfig;
}

/** Metrics for a service under test: real counters, no database behind the database figures. */
export function testMetrics(): Metrics {
  return new Metrics({} as Db, { isInitialized: false } as DataSource);
}
