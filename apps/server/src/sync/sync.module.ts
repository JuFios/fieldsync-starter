import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { DatabaseModule } from '../database/database.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ObservabilityModule } from '../observability/observability.module';
import { Clock, SystemClock } from './clock';
import { GcService } from './gc.service';
import { PullService } from './pull.service';
import { PushService } from './push.service';
import { SnapshotService } from './snapshot.service';
import { SyncController } from './sync.controller';

/** The sync protocol: push, pull, snapshot and the stream's endpoint, and the change log's GC. */
@Module({
  imports: [DatabaseModule, ObservabilityModule, AccessModule, NotificationsModule],
  controllers: [SyncController],
  providers: [{ provide: Clock, useClass: SystemClock }, PushService, PullService, SnapshotService, GcService],
})
export class SyncModule {}
