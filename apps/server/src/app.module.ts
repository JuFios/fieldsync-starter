import { Module, type DynamicModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_PIPE, Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { TypeOrmModule } from '@nestjs/typeorm';
import { LoggerModule } from 'nestjs-pino';
import type { DestinationStream } from 'pino';
import { AuthGuard } from './access/auth';
import { loggerParams } from './common/logging';
import { ProblemFilter } from './common/problem';
import { RateLimitGuard, rateLimitOptions } from './common/rate-limit';
import { RequestValidationPipe } from './common/validation';
import type { ServerConfig } from './config/config';
import { configModule, type EnvOverride } from './config/config.module';
import { DatabaseModule } from './database/database.module';
import { typeOrmOptions } from './database/typeorm';
import { HealthModule } from './health/health.module';
import { SyncModule } from './sync/sync.module';
import { ProtocolGuard } from './sync/protocol.guard';

@Module({
  imports: [DatabaseModule, SyncModule, HealthModule],
  providers: [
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
   * The application module with its configuration and infrastructure modules; the features are
   * the modules it imports (sync, health), each importing what it uses. Resolves only after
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
        ThrottlerModule.forRootAsync({ inject: [ConfigService, Reflector], useFactory: rateLimitOptions }),
      ],
    };
  }
}
