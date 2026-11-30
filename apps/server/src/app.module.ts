import { Module, type DynamicModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_PIPE } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { TerminusModule } from '@nestjs/terminus';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { LoggerModule } from 'nestjs-pino';
import type { DestinationStream } from 'pino';
import { Reflector } from '@nestjs/core';
import { AccessService } from './access';
import { ChangeListener } from './change-listener.service';
import { AuthGuard } from './auth';
import { Clock, SystemClock } from './clock';
import type { ServerConfig } from './config';
import { configModule, type EnvOverride } from './config.module';
import { typeOrmOptions } from './database/typeorm';
import { Db } from './db';
import { GcService } from './gc.service';
import { HealthController } from './health.controller';
import { HttpShutdownService } from './http-shutdown.service';
import { loggerParams } from './logging';
import { Metrics, MetricsServer } from './metrics';
import { ProblemFilter } from './problem';
import { ProtocolGuard } from './protocol.guard';
import { RateLimitGuard, rateLimitOptions } from './rate-limit';
import { PullService } from './pull.service';
import { PushService } from './push.service';
import { SnapshotService } from './snapshot.service';
import { StreamService } from './stream.service';
import { SyncController } from './sync.controller';
import { RequestValidationPipe } from './validation';

@Module({
  controllers: [SyncController, HealthController],
  providers: [
    Db,
    Metrics,
    MetricsServer,
    AccessService,
    { provide: Clock, useClass: SystemClock },
    PushService,
    PullService,
    SnapshotService,
    StreamService,
    ChangeListener,
    GcService,
    HttpShutdownService,
    // Global guards run in this order: the protocol version first, so an outdated client is told to
    // update whatever else is wrong; then the token, required unless a route is @Public() (NestJS
    // authentication docs).
    // The request limits run on both sides of the token check: per address before it, per user after
    // it (see RateLimitGuard).
    { provide: APP_GUARD, useClass: ProtocolGuard },
    { provide: APP_GUARD, useClass: RateLimitGuard },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: RateLimitGuard },
    // Global validation, registered in the module so in-process test applications get it too. It
    // checks DTO-typed parameters; `whitelist` strips properties a DTO does not declare.
    // `stopAtFirstError`: one message per invalid property.
    {
      provide: APP_PIPE,
      useValue: new RequestValidationPipe({ whitelist: true, transform: true, stopAtFirstError: true }),
    },
    // Every error is answered as a problem (RFC 9457), see ProblemFilter.
    { provide: APP_FILTER, useClass: ProblemFilter },
  ],
})
export class AppModule {
  /**
   * The application module with its configuration and infrastructure modules. Resolves only after
   * the configuration has been validated (see {@link configModule}); `env` replaces the process
   * environment, for tests. The log goes to stdout unless `logDestination` names another stream.
   */
  static async forRoot(env?: EnvOverride, logDestination?: DestinationStream): Promise<DynamicModule> {
    return {
      module: AppModule,
      imports: [
        await configModule(env),
        LoggerModule.forRootAsync({
          inject: [ConfigService],
          useFactory: (config: ServerConfig) => loggerParams(config, logDestination),
        }),
        TypeOrmModule.forRootAsync(typeOrmOptions('fieldsync-server')),
        ScheduleModule.forRoot(),
        // Failed checks are logged as JSON records through the application's logger.
        TerminusModule.forRoot({ errorLogStyle: 'json' }),
        ThrottlerModule.forRootAsync({ inject: [ConfigService, Reflector], useFactory: rateLimitOptions }),
      ],
    };
  }
}
