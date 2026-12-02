import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { ConfigError, loadConfig } from '../config';
import { createDataSource, dataSourceSettings } from './data-source';
import { parseMigrateCommand, type MigrateCommand, MIGRATE_USAGE } from './migrate-command';
import { revertLastMigration, runMigrations } from './migrator';

/**
 * `npm run migrate`: applies pending migrations (or reverts the last one) and exits. Run before
 * starting the server. It reads the server's configuration (same variables, same validation) and
 * opens a DataSource of one connection with the server's lock and idle-transaction timeouts but not
 * its statement timeout (see dataSourceSettings). Migrations run one after another on it; the lock
 * has a connection of its own (see runMigrations).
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
  const config = loadConfig();
  // Errors, warnings and progress on the console (Nest's default logger), no debug output.
  Logger.overrideLogger(['error', 'warn', 'log']);
  const ds = createDataSource(dataSourceSettings(config, 'migrate'));
  await ds.initialize();
  try {
    const logger = new Logger('Migrations');
    if (command === 'revert') {
      const reverted = await revertLastMigration(ds);
      logger.log(reverted ? `Reverted migration: ${reverted}` : 'No migration is applied; nothing to revert');
    } else {
      const applied = await runMigrations(ds);
      logger.log(applied.length ? `Applied migrations: ${applied.join(', ')}` : 'Database schema is up to date');
    }
  } finally {
    await ds.destroy();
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
