import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { DestinationStream } from 'pino';
import { APP_OPTIONS, configureApp } from '../../src/app.factory';
import { AppModule } from '../../src/app.module';

export interface RunningApp {
  app: INestApplication;
  close(): Promise<void>;
}

/** Request limits so high that no test reaches them unless it sets its own. */
export const RATE_LIMITS_OFF: Record<string, string> = {
  THROTTLE_IP_PER_MINUTE: '1000000',
  THROTTLE_WRITE_PER_SECOND: '100000',
  THROTTLE_WRITE_PER_MINUTE: '1000000',
  THROTTLE_READ_PER_SECOND: '100000',
  THROTTLE_READ_PER_MINUTE: '1000000',
  THROTTLE_STREAM_PER_MINUTE: '100000',
};

/** Settings every test app gets unless a test overrides them. */
const TEST_ENV: Record<string, string> = {
  SEED_DEMO: 'false',
  // Quiet unless a test reads the log (it passes a destination and its own level).
  LOG_LEVEL: 'silent',
  // A free port for each application's metrics endpoint, so test applications never collide.
  METRICS_PORT: '0',
  GC_INTERVAL_MS: '3600000',
  CHANGELOG_RETENTION_SECONDS: '604800',
  // Stress tests send bursts far above what one user's client does; the limits have tests of their own.
  ...RATE_LIMITS_OFF,
};

/**
 * Builds the real application against `databaseUrl` in-process, as the NestJS testing docs
 * describe (`Test.createTestingModule` + `app.init()`); requests go through supertest (see Api).
 * Settings go through the production validation, built from TEST_ENV plus the test's overrides
 * instead of the process environment.
 */
export async function startApp(
  databaseUrl: string,
  env: Record<string, string> = {},
  /** Where the application's JSON log goes (with LOG_LEVEL in `env`); stdout otherwise, at LOG_LEVEL silent. */
  logDestination?: DestinationStream,
): Promise<RunningApp> {
  const moduleRef = await Test.createTestingModule({
    imports: [await AppModule.forRoot({ ...TEST_ENV, ...env, DATABASE_URL: databaseUrl }, logDestination)],
  }).compile();
  // abortOnError: false makes Nest reject instead of aborting the Jest worker on a bootstrap error.
  // bufferLogs: Nest's messages wait for the JSON logger, as in production.
  const app = configureApp(
    moduleRef.createNestApplication<NestExpressApplication>({ ...APP_OPTIONS, bufferLogs: true, abortOnError: false }),
  );
  try {
    await app.init();
  } catch (err) {
    await app.close();
    throw err;
  }
  return { app, close: () => app.close() };
}
