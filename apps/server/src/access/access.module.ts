import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { AccessService } from './access';

/**
 * Which sites a user can access. The guard that authenticates requests is registered with the other
 * global guards in the application module, where their order is fixed.
 */
@Module({
  imports: [DatabaseModule],
  providers: [AccessService],
  exports: [AccessService],
})
export class AccessModule {}
