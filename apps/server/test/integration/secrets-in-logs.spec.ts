import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { inspect } from 'node:util';
import { asMutationId, type Mutation } from '@fieldsync/sync-core';
import { precondition } from '@fieldsync/test-kit';
import request from 'supertest';
import type { TestUser } from '../support/fixtures';
import { LogCapture } from '../support/log-capture';
import { describeWithDb, useIntegration } from '../support/integration';
import { eventually, listenOnLoopback, openStream } from '../support/stream';

/**
 * The forms a token can take in a log: as sent, and its stored SHA-256 in hex, base64, as a Node
 * Buffer printed by `inspect` and as JSON writes a Buffer (its bytes as a list of numbers).
 */
function forms(token: string): string[] {
  const hash = createHash('sha256').update(token, 'utf8').digest();
  return [
    token,
    hash.toString('hex'),
    hash.toString('base64'),
    inspect(hash).slice(0, 40),
    JSON.stringify(hash.toJSON().data).slice(1, 40),
  ];
}

/**
 * Task 4: secrets stay out of the logs. Each path that logs about a request (refusals, the event
 * stream, failed queries, a failed query's error object, start-up with demo users, the request id) is
 * taken with real tokens in the header; then no form of any token appears in anything the application
 * logged, at every level.
 */
describeWithDb('secrets in the log', () => {
  const log = new LogCapture();
  // Demo users (well-known tokens), a short lock wait so a query can fail on the authentication path,
  // and one stream per user so the next one is refused.
  const ctx = useIntegration(
    {
      SEED_DEMO: 'true',
      DB_LOCK_TIMEOUT_MS: '200',
      STREAMS_PER_USER: '1',
      STREAM_HEARTBEAT_MS: '1000',
      LOG_LEVEL: 'trace',
    },
    log,
  );
  const DEMO_TOKENS = ['admin-token', 'tech-a-token', 'tech-b-token'];

  const leaks = (tokens: string[]) =>
    log.lines.filter((line) => tokens.some((token) => forms(token).some((form) => line.includes(form))));
  const logged = (event: string) => log.events(event).length > 0;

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

    // A token sent as the body, which is not JSON: refused by the body parser, and logged.
    const malformed = await request(ctx.server.app.getHttpServer() as Server)
      .post('/sync/push')
      .set('content-type', 'application/json')
      .send(owner.token);
    expect(malformed.status).toBe(400);
    expect(log.records.filter((r) => r.requestId === malformed.headers['x-request-id'])).toHaveLength(1);

    // A request id the caller chose (here its token) is never taken: the server names it, in the log
    // and in the answer.
    const echoed = await ctx.api.get('/me', other.token, { 'X-Request-Id': other.token });
    expect(echoed.status).toBe(200);
    expect(echoed.headers['x-request-id']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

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

    // Queries that fail with the token's hash as their parameter: on the authentication path, and at
    // a stream's access check, whose error object (with its parameters) is logged.
    const checked = await openStream(port, { authorization: `Bearer ${other.token}` });
    expect(await eventually(() => checked.text().includes('event: ready'), 3_000)).toBe(true);
    const lock = await ctx.db.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('LOCK TABLE users IN ACCESS EXCLUSIVE MODE');
      expect((await ctx.api.get('/me', other.token)).status).toBe(503);
      await checked.ended;
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }

    // Every path above logged something, so the check below looks at real log lines.
    expect({
      seedDemo: logged('seed.demo'),
      clientRefused: log.events('client.refused').some((r) => r.clientId === clientId),
      streamRefused: logged('stream.refused'),
      streamEnded: logged('stream.token_invalid'),
      queryFailed: logged('db.query_failed'),
      errorObject: log.events('stream.access_check_failed').some((r) => typeof r.err === 'object'),
      refusedRequests: log.records.filter((r) => r.msg === 'request completed' && r.level === 'warn').length > 0,
    }).toEqual({
      seedDemo: true,
      clientRefused: true,
      streamRefused: true,
      streamEnded: true,
      queryFailed: true,
      errorObject: true,
      refusedRequests: true,
    });
    expect(leaks([...users.map((u) => u.token), unknown, ...DEMO_TOKENS])).toEqual([]);
  });
});
