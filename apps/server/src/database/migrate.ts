import 'reflect-metadata';
import { Logger, Module, type DynamicModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { ConfigError } from '../config/config';
import { configModule } from '../config/config.module';
import { parseMigrateCommand, type MigrateCommand, MIGRATE_USAGE } from './migrate-command';
import { revertLastMigration, runMigrations } from './migrator';
import { typeOrmOptions } from './typeorm';

/**
 * The migration command's own module: the server's configuration (same variables, same validation)
 * and a DataSource of one connection with the server's lock and idle-transaction timeouts but not
 * its statement timeout (see typeOrmOptions).
 * Migrations run one after another on it; the lock has a connection of its own (see runMigrations).
 */
@Module({})
class MigrationModule {
  static async forRoot(): Promise<DynamicModule> {
    return {
      module: MigrationModule,
      imports: [await configModule(), TypeOrmModule.forRootAsync(typeOrmOptions('migrate'))],
    };
  }
}

/**
 * `npm run migrate`: applies pending migrations (or reverts the last one) and exits. Run before
 * starting the server. A Nest standalone application, so configuration and the DataSource come from
 * the same modules as in the server.
 */
async function main(): Promise<void> {
  let command: MigrateCommand;
  try {
    command = parseMigrateCommand(process.argv.slice(2));
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`${err instanceof Error ? err.message : String(err)}\n\n${MIGRATE_USAGE}`);
    process.exit(2);
  }
  if (command === 'help') {
    // eslint-disable-next-line no-console
    console.log(MIGRATE_USAGE);
    return;
  }
  const app = await NestFactory.createApplicationContext(await MigrationModule.forRoot(), {
    logger: ['error', 'warn', 'log'],
    abortOnError: false,
  });
  try {
    const logger = new Logger('Migrations');
    if (command === 'revert') {
      const reverted = await revertLastMigration(app.get(DataSource));
      logger.log(reverted ? `Reverted migration: ${reverted}` : 'No migration is applied; nothing to revert');
    } else {
      const applied = await runMigrations(app.get(DataSource));
      logger.log(applied.length ? `Applied migrations: ${applied.join(', ')}` : 'Database schema is up to date');
    }
  } finally {
    await app.close();
  }
}

main().catch((err: unknown) => {
  // Print the message only: errors from the driver can carry query parameters.
  // eslint-disable-next-line no-console
  console.error(
    err instanceof ConfigError ? err.message : `Migration failed: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
});
