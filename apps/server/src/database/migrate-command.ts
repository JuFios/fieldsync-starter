import { parseArgs } from 'node:util';

export const MIGRATE_USAGE = `Usage: npm run migrate [-- --revert]
       node apps/server/dist/database/migrate.js [--revert]   (in the server image)

Applies the pending migrations, or with --revert reverts the last applied one, and exits.
DATABASE_URL and the other server variables configure the connection (see README, Configuration).

Options:
  --revert    revert the last applied migration (one per run; run again to revert more)
  -h, --help  show this help`;

export type MigrateCommand = 'apply' | 'revert' | 'help';

/**
 * The migration command's arguments. Anything but the options in {@link MIGRATE_USAGE} throws
 * (Node.js `parseArgs` in strict mode), so a mistyped option never applies migrations instead.
 */
export function parseMigrateCommand(argv: readonly string[]): MigrateCommand {
  const { values } = parseArgs({
    args: [...argv],
    options: { revert: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) return 'help';
  return values.revert ? 'revert' : 'apply';
}
