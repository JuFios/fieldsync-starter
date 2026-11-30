import { Module } from '@nestjs/common';
import { ObservabilityModule } from '../observability/observability.module';
import { ChangeListener } from './change-listener.service';
import { StreamService } from './stream.service';

/** The notification streams of this instance, and the listener that pokes them for every instance's changes. */
@Module({
  imports: [ObservabilityModule],
  providers: [StreamService, ChangeListener],
  exports: [StreamService, ChangeListener],
})
export class NotificationsModule {}
