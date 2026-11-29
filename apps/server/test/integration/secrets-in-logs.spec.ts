import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import type { LoggerService } from '@nestjs/common';
import { asMutationId, type Mutation } from '@fieldsync/sync-core';
import { precondition } from '@fieldsync/test-kit';
import type { TestUser } from '../support/fixtures';
import { describeWithDb, useIntegration } from '../support/integration';
import { eventually, listenOnLoopback, openStream } from '../support/stream';

/** Every line the application logs, at every level, with every argument as Node would print it. */
class CapturingLogger implements LoggerService {
  readonly lines: string[] = [];
  private record =
    (level: string) =>
    (message: unknown, ...rest: unknown[]) => {
      this.lines.push(
        [level, message, ...rest]
          .map((part) => (typeof part === 'string' ? part : inspect(part, { depth: 10 })))
          .join(' '),
      );
    };
  log = this.record('log');
  error = this.record('error');
  warn = this.record('warn');
  debug = this.record('debug');
  verbose = this.record('verbose');
  fatal = this.record('fatal');
}

/** The forms a token can take in a log: as sent, and its stored SHA-256 in hex, base64 and as a Node Buffer. */
function forms(token: string): string[] {
  const hash = createHash('sha256').update(token, 'utf8').digest();
  return [token, hash.toString('hex'), hash.toString('base64'), inspect(hash).slice(0, 40)];
}

/**
 * ТЗ 4: secrets stay out of the logs. Each path that logs about a request (refusals, the event
 * stream, failed queries, start-up with demo users) is taken with real tokens in the header; then no
 * form of any token appears in anything the application logged.
 */
describeWithDb('secrets in the log', () => {
  const logger = new CapturingLogger();
  // Demo users (well-known tokens), a short lock wait so a query can fail on the authentication path,
  // and one stream per user so the next one is refused.
  const ctx = useIntegration(
    { SEED_DEMO: 'true', DB_LOCK_TIMEOUT_MS: '200', STREAMS_PER_USER: '1', STREAM_HEARTBEAT_MS: '1000' },
    logger,
  );
  const DEMO_TOKENS = ['admin-token', 'tech-a-token', 'tech-b-token'];

  const leaks = (tokens: string[]) =>
    logger.lines.filter((line) => tokens.some((token) => forms(token).some((form) => line.includes(form))));
  const logged = (fragment: string) => logger.lines.some((line) => line.includes(fragment));

  it('logs no token, in any form, on the paths that log about a request', async () => {
    const site = await ctx.fixtures.site();
    const owner = await ctx.fixtures.technician(site);
    const other = await ctx.fixtures.technician(site);
    const create: Mutation = {
      id: asMutationId(1),
      name: 'ticket.create',
      args: { id: randomUUID(), siteId: site, title: 'T', description: '' },
    };
    const users: TestUser[] = [owner, other];

    // A client id of another user: refused and logged as a security event, on push and on pull.
    const clientId = randomUUID();
    precondition(
      (await ctx.api.post('/sync/push', { clientId, mutations: [create] }, owner.token)).status === 201,
      'the owner took the client id',
    );
    expect((await ctx.api.post('/sync/push', { clientId, mutations: [] }, other.token)).status).toBe(403);
    expect((await ctx.api.get(`/sync/pull?cursor=0&clientId=${clientId}`, other.token)).status).toBe(403);

    // Credentials that are refused: an unknown token, and a valid one in the URL.
    const unknown = randomBytes(24).toString('hex');
    expect((await ctx.api.get('/me', unknown)).status).toBe(401);
    expect((await ctx.api.get(`/me?token=${owner.token}`)).status).toBe(401);

    // The event stream: a second one is refused, the first ends once its token is replaced.
    const port = await listenOnLoopback(ctx.server.app);
    const stream = await openStream(port, { authorization: `Bearer ${owner.token}` });
    expect(await eventually(() => stream.text().includes('event: ready'), 3_000)).toBe(true);
    const refused = await openStream(port, { authorization: `Bearer ${owner.token}` });
    expect(refused.status).toBe(429);
    refused.close();
    await ctx.db.query(`UPDATE users SET token_hash = sha256(gen_random_uuid()::text::bytea) WHERE id = $1`, [
      owner.id,
    ]);
    await stream.ended;

    // A query that fails on the authentication path, whose parameter is the token's hash.
    const lock = await ctx.db.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('LOCK TABLE users IN ACCESS EXCLUSIVE MODE');
      // Whatever status the failure gets, the log line about it is what this test is after.
      expect((await ctx.api.get('/me', other.token)).status).toBeGreaterThanOrEqual(500);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }

    // Every path above logged something, so the check below looks at real log lines.
    expect({
      seedDemo: logged('SEED_DEMO is on'),
      clientRefused: logged(`was refused client ${clientId}`),
      streamRefused: logged('was refused a notification stream'),
      streamEnded: logged('its token is no longer valid'),
      queryFailed: logged('Query failed'),
    }).toEqual({ seedDemo: true, clientRefused: true, streamRefused: true, streamEnded: true, queryFailed: true });
    expect(leaks([...users.map((u) => u.token), unknown, ...DEMO_TOKENS])).toEqual([]);
  });
});
