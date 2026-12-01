import { Module } from '@nestjs/common';
import { Db } from './db';

/**
 * SQL access to the application's database. The DataSource itself comes from `TypeOrmModule`
 * (registered once, in the application module), which opens and closes the pool.
 */
@Module({
  providers: [Db],
  exports: [Db],
})
export class DatabaseModule {}
