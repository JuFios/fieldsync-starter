import { SafeTypeOrmLogger } from '../src/database/logger';

function capture() {
  const lines: Array<[string, unknown, string?]> = [];
  const sink = {
    log: (m: unknown, text?: string) => lines.push(text === undefined ? ['log', m] : ['log', m, text]),
    warn: (m: unknown, text?: string) => lines.push(text === undefined ? ['warn', m] : ['warn', m, text]),
    error: (m: unknown, text?: string) => lines.push(text === undefined ? ['error', m] : ['error', m, text]),
  };
  return { lines, logger: new SafeTypeOrmLogger(sink) };
}

const QUERY = `SELECT id, role
  FROM users WHERE token = $1`;

describe('SafeTypeOrmLogger', () => {
  it('logs failed queries without their parameters', () => {
    const { lines, logger } = capture();
    logger.logQueryError(new Error('connection reset'), QUERY, ['secret-token']);
    logger.logQueryError('timeout', QUERY, ['secret-token']);
    const query = 'SELECT id, role FROM users WHERE token = $1';
    expect(lines).toEqual([
      ['error', { event: 'db.query_failed', error: 'connection reset', query }, 'Query failed'],
      ['error', { event: 'db.query_failed', error: 'timeout', query }, 'Query failed'],
    ]);
    expect(JSON.stringify(lines)).not.toContain('secret-token');
  });

  it('logs slow queries without their parameters', () => {
    const { lines, logger } = capture();
    logger.logQuerySlow(1500, QUERY, ['secret-token']);
    expect(lines).toEqual([
      [
        'warn',
        { event: 'db.query_slow', durationMs: 1500, query: 'SELECT id, role FROM users WHERE token = $1' },
        'Slow query',
      ],
    ]);
  });

  it('does not log successful queries or schema builds', () => {
    const { lines, logger } = capture();
    logger.logQuery(QUERY, ['secret-token']);
    logger.logSchemaBuild('CREATE TABLE x');
    expect(lines).toEqual([]);
  });

  it('passes migration progress and driver messages through', () => {
    const { lines, logger } = capture();
    logger.logMigration('Migration InitialSchema has been executed successfully.');
    logger.log('warn', 'pool warning');
    logger.log('info', 'info message');
    expect(lines).toEqual([
      ['log', 'Migration InitialSchema has been executed successfully.'],
      ['warn', 'pool warning'],
      ['log', 'info message'],
    ]);
  });
});
