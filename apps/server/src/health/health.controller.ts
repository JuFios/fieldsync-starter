import { Controller, Get, Res, ServiceUnavailableException } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiServiceUnavailableResponse, ApiTags } from '@nestjs/swagger';
import {
  HealthCheck,
  HealthCheckService,
  HealthIndicatorService,
  TypeOrmHealthIndicator,
  type HealthCheckResult,
  type HealthIndicatorResult,
} from '@nestjs/terminus';
import type { Response } from 'express';
import { DataSource } from 'typeorm';
import { ChangeListener } from '../notifications/change-listener.service';
import { pendingMigrations } from '../database/migrator';
import { HttpShutdownService } from './http-shutdown.service';
import { Public } from '../common/public.decorator';
import { StreamService } from '../notifications/stream.service';

/** Longest a readiness check waits for the database. */
const CHECK_TIMEOUT_MS = 1_000;

/** Rejects after `ms`, so a check of a database that does not answer ends. */
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout of ${ms}ms exceeded`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

const RESULT_EXAMPLE = {
  status: 'ok',
  info: { database: { status: 'up' }, migrations: { status: 'up' }, listener: { status: 'up' } },
  error: {},
  details: { database: { status: 'up' }, migrations: { status: 'up' }, listener: { status: 'up' } },
};

/**
 * Health of the server (`@nestjs/terminus`), on the API's port without a token: an orchestrator or a
 * load balancer probes it. Answers name no host, error message or setting of the database (the port
 * is public); the reasons are in the log and the metrics.
 */
@ApiTags('health')
@Public()
@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly indicator: HealthIndicatorService,
    private readonly database: TypeOrmHealthIndicator,
    private readonly dataSource: DataSource,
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
  })
  check() {
    return { status: 'ok', streams: this.streams.count };
  }

  @Get('live')
  @HealthCheck()
  @ApiOperation({
    summary: 'Liveness: the process answers',
    description:
      'Checks nothing outside the process, so an orchestrator restarts the server only when it hangs, not when the ' +
      'database is away (restarting would not bring the database back).',
  })
  @ApiOkResponse({
    description: 'The process answers.',
    schema: { example: { status: 'ok', info: {}, error: {}, details: {} } },
  })
  live(): Promise<HealthCheckResult> {
    return this.health.check([]);
  }

  @Get('ready')
  @HealthCheck()
  @ApiOperation({
    summary: 'Readiness: the server can serve sync requests and poke its streams',
    description:
      'Up when the database answers within a second, its schema has no pending migration, the connection that ' +
      'listens for changes is open (without it, streams here are not poked) and the server is not shutting down.',
  })
  @ApiOkResponse({ description: 'Ready.', schema: { example: RESULT_EXAMPLE } })
  @ApiServiceUnavailableResponse({
    description: 'Not ready; `error` names the failed checks (database, migrations, listener, shutdown).',
  })
  async ready(@Res({ passthrough: true }) res: Response): Promise<HealthCheckResult> {
    try {
      return await this.health.check([
        () => this.database.pingCheck('database', { timeout: CHECK_TIMEOUT_MS }),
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

  private async migrations(): Promise<HealthIndicatorResult<'migrations'>> {
    const check = this.indicator.check('migrations');
    try {
      const pending = await within(CHECK_TIMEOUT_MS, pendingMigrations(this.dataSource));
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
