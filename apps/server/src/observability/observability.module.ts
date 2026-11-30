import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { Metrics, MetricsServer } from './metrics';

/** The application's Prometheus metrics and the endpoint that serves them on a port of its own. */
@Module({
  imports: [DatabaseModule],
  providers: [Metrics, MetricsServer],
  exports: [Metrics],
})
export class ObservabilityModule {}
