import { parseMigrateCommand } from '../src/database/migrate-command';

describe('the migrate command line', () => {
  it('applies the pending migrations without options', () => {
    expect(parseMigrateCommand([])).toBe('apply');
  });

  it('reverts the last migration with --revert', () => {
    expect(parseMigrateCommand(['--revert'])).toBe('revert');
  });

  it('shows the help with --help or -h, even next to --revert', () => {
    expect(parseMigrateCommand(['--help'])).toBe('help');
    expect(parseMigrateCommand(['-h'])).toBe('help');
    expect(parseMigrateCommand(['--revert', '--help'])).toBe('help');
  });

  it.each([
    [['--revrt'], "Unknown option '--revrt'"],
    [['revert'], "Unexpected argument 'revert'"],
    [['--revert=yes'], "Option '--revert' does not take an argument"],
    [['-r'], "Unknown option '-r'"],
  ])('refuses %j instead of applying the migrations', (argv, message) => {
    // Node.js's own error, so the message names what was wrong; the class is from another realm here.
    expect(() => parseMigrateCommand(argv)).toThrow(message);
  });
});
