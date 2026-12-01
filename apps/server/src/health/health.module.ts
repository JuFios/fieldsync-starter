import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { NotificationsModule } from '../notifications/notifications.module';
import { HealthController } from './health.controller';
import { HttpShutdownService } from './http-shutdown.service';

/** Liveness and readiness, and the graceful stop of the HTTP server that readiness reports. */
@Module({
  // Failed checks are logged as JSON records through the application's logger.
  imports: [TerminusModule.forRoot({ errorLogStyle: 'json' }), NotificationsModule],
  controllers: [HealthController],
  providers: [HttpShutdownService],
})
export class HealthModule {}
