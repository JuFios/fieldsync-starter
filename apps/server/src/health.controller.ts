import { Controller, Get, Res, ServiceUnavailableException } from '@nestjs/common';
import {
  ApiExtraModels,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import {
  HealthCheck,
  HealthCheckService,
  HealthIndicatorService,
  type HealthCheckResult,
  type HealthIndicatorResult,
} from '@nestjs/terminus';
import type { Response } from 'express';
import { ChangeListener } from './change-listener.service';
import { pendingMigrations } from './database/migrator';
import { Db } from './db';
import { HttpShutdownService } from './http-shutdown.service';
import { answerHeaders, ProblemDto, problemResponse } from './api-docs';
import { Public } from './public.decorator';
import { StreamService } from './stream.service';

/** Longest a readiness check waits for the database. */
const CHECK_TIMEOUT_MS = 1_000;

/** A check that took longer than its limit. */
class CheckTimeoutError extends Error {}

/** Rejects after `ms`, so a check of a database that does not answer ends. */
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CheckTimeoutError(`timeout of ${ms}ms exceeded`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** A check's result in a terminus answer: `up` or `down`, with facts of the check. */
const CHECK_RESULTS = {
  type: 'object',
  additionalProperties: {
    type: 'object',
    properties: { status: { type: 'string', enum: ['up', 'down'] } },
    required: ['status'],
    additionalProperties: true,
  },
};

/** The answer of a terminus health check (`HealthCheckResult`). */
const RESULT_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['ok', 'error', 'shutting_down'] },
    info: { ...CHECK_RESULTS, description: 'The checks that are up.' },
    error: { ...CHECK_RESULTS, description: 'The checks that are down.' },
    details: { ...CHECK_RESULTS, description: 'Every check.' },
  },
  required: ['status', 'info', 'error', 'details'],
};

const UP = { status: 'up' };
const READY_EXAMPLE = {
  status: 'ok',
  info: { database: UP, migrations: UP, listener: UP, shutdown: UP },
  error: {},
  details: { database: UP, migrations: UP, listener: UP, shutdown: UP },
};
const NOT_READY_EXAMPLE = {
  status: 'error',
  info: { database: UP, migrations: UP, shutdown: UP },
  error: { listener: { status: 'down' } },
  details: { database: UP, migrations: UP, listener: { status: 'down' }, shutdown: UP },
};

/**
 * `@HealthCheck` without its own OpenAPI answers: terminus would document every check route with a
 * generic example (a `database` check on liveness, a `redis` check in the 503), replacing the routes'
 * own. `noCache` must be named, since an options object replaces the defaults.
 */
const HEALTH_CHECK = { noCache: true, swaggerDocumentation: false } as const;

/**
 * Health of the server (`@nestjs/terminus`), on the API's port without a token: an orchestrator or a
 * load balancer probes it. Answers name no host, error message or setting of the database (the port
 * is public); the reasons are in the log and the metrics.
 */
@ApiTags('health')
@ApiExtraModels(ProblemDto)
// Health routes take no token, but the per-address request limit counts them too.
@ApiTooManyRequestsResponse(
  problemResponse('The address is over its request limit (TOO_MANY_REQUESTS): retry after Retry-After.', {
    retryAfter: true,
  }),
)
@Public()
@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly indicator: HealthIndicatorService,
    private readonly db: Db,
    private readonly listener: ChangeListener,
    private readonly shutdown: HttpShutdownService,
    private readonly streams: StreamService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Liveness of the server process (the same as /health/live)' })
  @ApiOkResponse({
    description: 'The process is running; `streams` is the number of open notification streams.',
    schema: {
      type: 'object',
      properties: { status: { type: 'string', enum: ['ok'] }, streams: { type: 'integer', minimum: 0 } },
      required: ['status', 'streams'],
    },
    headers: answerHeaders(),
  })
  check() {
    return { status: 'ok', streams: this.streams.count };
  }

  @Get('live')
  @HealthCheck(HEALTH_CHECK)
  @ApiOperation({
    summary: 'Liveness: the process answers',
    description:
      'Checks nothing outside the process, so an orchestrator restarts the server only when it hangs, not when the ' +
      'database is away (restarting would not bring the database back).',
  })
  @ApiOkResponse({
    description: 'The process answers.',
    headers: answerHeaders({ noStore: true }),
    schema: { ...RESULT_SCHEMA, example: { status: 'ok', info: {}, error: {}, details: {} } },
  })
  live(): Promise<HealthCheckResult> {
    return this.health.check([]);
  }

  @Get('ready')
  @HealthCheck(HEALTH_CHECK)
  @ApiOperation({
    summary: 'Readiness: the server can serve sync requests and poke its streams',
    description:
      'Up when the database answers within a second, its schema has no pending migration, the connection that ' +
      'listens for changes is open (without it, streams here are not poked) and the server is not shutting down.',
  })
  @ApiOkResponse({
    description: 'Ready.',
    headers: answerHeaders({ noStore: true }),
    schema: { ...RESULT_SCHEMA, example: READY_EXAMPLE },
  })
  @ApiServiceUnavailableResponse({
    description: 'Not ready; `error` names the failed checks (database, migrations, listener, shutdown).',
    headers: answerHeaders({ noStore: true }),
    schema: { ...RESULT_SCHEMA, example: NOT_READY_EXAMPLE },
  })
  async ready(@Res({ passthrough: true }) res: Response): Promise<HealthCheckResult> {
    try {
      return await this.health.check([
        () => this.database(),
        () => this.migrations(),
        () => this.listening(),
        () => this.running(),
      ]);
    } catch (err) {
      // Terminus answers with its result; the problem filter would replace it with a generic problem.
      if (!(err instanceof ServiceUnavailableException)) throw err;
      res.status(503);
      return err.getResponse() as HealthCheckResult;
    }
  }

  /**
   * Up when the database answers `SELECT 1` within the limit. Down without the driver's message, which
   * can name the database, its host or its user; only an expired limit is named.
   */
  private async database(): Promise<HealthIndicatorResult<'database'>> {
    const check = this.indicator.check('database');
    try {
      await within(CHECK_TIMEOUT_MS, this.db.query('SELECT 1'));
      return check.up();
    } catch (err) {
      return err instanceof CheckTimeoutError ? check.down(err.message) : check.down();
    }
  }

  private async migrations(): Promise<HealthIndicatorResult<'migrations'>> {
    const check = this.indicator.check('migrations');
    try {
      const pending = await within(CHECK_TIMEOUT_MS, pendingMigrations(this.db.dataSource));
      return pending.length === 0 ? check.up() : check.down({ pending: pending.length });
    } catch {
      return check.down();
    }
  }

  private listening(): HealthIndicatorResult<'listener'> {
    const check = this.indicator.check('listener');
    return this.listener.listening ? check.up() : check.down();
  }

  private running(): HealthIndicatorResult<'shutdown'> {
    const check = this.indicator.check('shutdown');
    return this.shutdown.stopping ? check.down() : check.up();
  }
}
