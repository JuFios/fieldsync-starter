import { randomUUID } from 'node:crypto';
import { Agent, request, type Server } from 'node:http';
import { Logger } from '@nestjs/common';
import { PROTOCOL_HEADER, PROTOCOL_VERSION, type PushResponse } from '@fieldsync/sync-core';
import { StreamService } from '../../src/notifications/stream.service';
import { startApp } from '../support/app';
import { createTestDatabase, type TestDatabase } from '../support/database';
import { Fixtures, type TestUser } from '../support/fixtures';
import { describeWithDb } from '../support/integration';
import { eventually, listenOnLoopback, openStream } from '../support/stream';
import { Pool } from 'pg';

/** One request through `agent` (a POST when there is a body), with its answer read to the end. */
function send(
  agent: Agent,
  port: number,
  token: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const headers = {
      authorization: `Bearer ${token}`,
      [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    };
    const method = body === undefined ? 'GET' : 'POST';
    const req = request({ host: '127.0.0.1', port, path, method, headers, agent }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/**
 * The notification stream over real HTTP connections: subscribers go away with their connection
 * (F-35), an idle stream carries heartbeats (F-35), and shutdown is not held up by open streams (F-35)
 * nor cuts off a push in progress.
 */
describeWithDb('GET /sync/stream', () => {
  let database: TestDatabase;
  let pool: Pool;
  let user: TestUser;
  let site: string;

  beforeAll(async () => {
    database = await createTestDatabase();
    pool = new Pool({ connectionString: database.url, max: 2 });
    // The forced drop in afterAll can end a connection `pool.end()` has not closed yet; without a
    // listener the pool's 'error' would crash the test process (node-postgres, Pool: events).
    pool.on('error', () => undefined);
    const fixtures = new Fixtures(pool);
    site = await fixtures.site();
    user = await fixtures.user('technician', [site]);
  });
  afterAll(async () => {
    await pool.end();
    await database.drop();
  });

  const auth = () => ({ authorization: `Bearer ${user.token}` });

  describe('a stream the server cannot open', () => {
    it('ends without sending the error to the client, and logs it', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const running = await startApp(database.url);
      try {
        const port = await listenOnLoopback(running.app);
        // The lookup of the user's sites, which runs once the response has started, fails.
        await pool.query('ALTER TABLE user_sites RENAME TO user_sites_away');
        let stream: Awaited<ReturnType<typeof openStream>>;
        try {
          stream = await openStream(port, auth());
          await stream.ended;
        } finally {
          await pool.query('ALTER TABLE user_sites_away RENAME TO user_sites');
        }
        expect({ status: stream.status, text: stream.text().trim() }).toEqual({ status: 200, text: '' });
        expect(logged).toHaveBeenCalledWith(
          { event: 'stream.failed', err: expect.objectContaining({ message: expect.stringContaining('user_sites') }) },
          'A notification stream failed',
        );
      } finally {
        logged.mockRestore();
        await running.close();
      }
    });
  });

  describe('subscribers', () => {
    it('removes the subscriber of a stream whose client goes away', async () => {
      const server = await startApp(database.url);
      try {
        const port = await listenOnLoopback(server.app);
        const streams = server.app.get(StreamService);
        const stream = await openStream(port, auth());
        expect(stream.status).toBe(200);
        expect(await eventually(() => streams.count === 1, 2_000)).toBe(true);

        stream.close();

        expect(await eventually(() => streams.count === 0, 2_000)).toBe(true);
      } finally {
        await server.close();
      }
    });

    it('keeps no subscriber after many clients connect and go away', async () => {
      const server = await startApp(database.url);
      try {
        const port = await listenOnLoopback(server.app);
        const streams = server.app.get(StreamService);
        for (let round = 0; round < 10; round += 1) {
          const opened = await Promise.all(Array.from({ length: 10 }, () => openStream(port, auth())));
          for (const stream of opened) stream.close();
        }
        expect(await eventually(() => streams.count === 0, 5_000)).toBe(true);
      } finally {
        await server.close();
      }
    });

    // Nest starts listening for the connection's close only once the handler has returned, and the
    // guards before it look the token up in the database: a client that leaves meanwhile must not
    // keep a stream, its place in the user's limit and two queries per heartbeat for good.
    it('keeps no stream of a client that left while its token was being checked', async () => {
      const server = await startApp(database.url, { DB_LOCK_TIMEOUT_MS: '15000' });
      try {
        const port = await listenOnLoopback(server.app);
        const streams = server.app.get(StreamService);
        const opening = jest.spyOn(streams, 'events');
        const http = server.app.getHttpServer() as Server;
        const connections = () => new Promise<number>((done) => http.getConnections((_e, n) => done(n)));
        const holder = await pool.connect();
        try {
          // The token lookup waits for this lock, so the request is held inside the guards.
          await holder.query('BEGIN');
          await holder.query('LOCK TABLE users IN ACCESS EXCLUSIVE MODE');
          const waiting = request({
            host: '127.0.0.1',
            port,
            path: '/sync/stream',
            headers: { ...auth(), [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
          });
          waiting.on('error', () => undefined);
          waiting.end();
          const blocked = async () =>
            (
              await pool.query(
                `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
              )
            ).rowCount === 1;
          expect(await eventually(blocked, 5_000)).toBe(true);
          waiting.destroy();
          expect(await eventually(async () => (await connections()) === 0, 2_000)).toBe(true);
        } finally {
          await holder.query('COMMIT');
          holder.release();
        }
        // The guards pass and the handler runs for a connection that is already closed.
        expect(await eventually(() => opening.mock.calls.length === 1, 5_000)).toBe(true);
        expect(await eventually(() => streams.count > 0, 500)).toBe(false);
        expect(streams.countOf(user.id)).toBe(0);
      } finally {
        await server.close();
      }
    });
  });

  describe('heartbeat', () => {
    it('sends a heartbeat on an idle stream at the configured interval', async () => {
      const server = await startApp(database.url, { STREAM_HEARTBEAT_MS: '1000' });
      try {
        const port = await listenOnLoopback(server.app);
        const stream = await openStream(port, auth());
        try {
          expect(await eventually(() => stream.text().includes('event: heartbeat'), 3_000)).toBe(true);
        } finally {
          stream.close();
        }
      } finally {
        await server.close();
      }
    });
  });

  describe('shutdown', () => {
    it('lets the application close while a stream is open, and ends the stream', async () => {
      const server = await startApp(database.url);
      const port = await listenOnLoopback(server.app);
      const stream = await openStream(port, auth());
      let closed = false;
      const closing = server.close().then(() => (closed = true));
      try {
        expect(await eventually(() => closed, 5_000)).toBe(true);
        await stream.ended;
      } finally {
        stream.close();
        await closing;
      }
    }, 15_000);

    // Experiment: steady state = a push of the client was applied; inject = the next push waits for
    // its client row, which the test holds, the application is closed meanwhile, and the client
    // keeps using its one connection afterwards; expected = the push is answered as if nothing
    // happened, applied once, only then is the pool closed, and the client's later requests do not
    // keep the application from closing.
    it.each([
      ['a push in flight', false],
      ['a push in flight and an open stream', true],
    ])(
      'answers %s, then closes although its client keeps using the connection',
      async (_case, withStream) => {
        // Longer than the test holds the row, so it is not the lock timeout that ends the push.
        const server = await startApp(database.url, { DB_LOCK_TIMEOUT_MS: '15000' });
        const port = await listenOnLoopback(server.app);
        const clientId = randomUUID();
        const ticket = randomUUID();
        // One connection, kept alive between requests, as a browser or a proxy in front of it does.
        const agent = new Agent({ keepAlive: true, maxSockets: 1 });
        const push = async (id: number, name: string, args: Record<string, unknown>) => {
          const res = await send(agent, port, user.token, '/sync/push', { clientId, mutations: [{ id, name, args }] });
          return { status: res.status, body: JSON.parse(res.text) as PushResponse };
        };
        const lock = await pool.connect();
        const stream = withStream ? await openStream(port, auth()) : undefined;
        let closing: Promise<void> | undefined;
        let closed = false;
        try {
          const created = await push(1, 'ticket.create', { id: ticket, siteId: site, title: 'T', description: '' });
          expect(created.status).toBe(201);
          await lock.query('BEGIN');
          await lock.query('SELECT 1 FROM clients WHERE client_id = $1 FOR UPDATE', [clientId]);
          let answered = false;
          const inFlight = push(2, 'ticket.setStatus', { id: ticket, siteId: site, from: 'open', to: 'in_progress' })
            // A cut connection is an outcome to report, not a rejection to leave unhandled.
            .catch((err: unknown) => ({ status: 0, body: String(err) }))
            .finally(() => (answered = true));
          const waitingForTheRow = async () =>
            (
              await pool.query(
                `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
              )
            ).rowCount === 1;
          expect(await eventually(waitingForTheRow, 5_000)).toBe(true);

          closing = server.close().then(() => {
            closed = true;
          });
          // The shutdown has reached the HTTP server: it takes no new connection and waits for this one.
          const httpServer = server.app.getHttpServer() as Server;
          expect(await eventually(() => !httpServer.listening, 5_000)).toBe(true);
          // The stream ends at once, while the push is still waiting.
          if (stream) await stream.ended;
          expect({ answered, closed }).toEqual({ answered: false, closed: false });

          await lock.query('ROLLBACK');

          await expect(inFlight).resolves.toEqual({
            status: 201,
            body: { results: [{ id: 2, status: 'applied', version: expect.any(Number) as number }], lastMutationId: 2 },
          });
          // The client goes on at once, request after request. Left open, its connection would hold
          // the shutdown for as long as it is used (and for the keep-alive timeout, 5 s, after).
          const goingOn = async () => {
            await send(agent, port, user.token, '/health').catch(() => undefined);
            return closed;
          };
          expect(await eventually(goingOn, 2_000)).toBe(true);
          const { rows } = await pool.query<{ changes: string; last: string; status: string }>(
            `SELECT (SELECT count(*) FROM change_log WHERE entity_id = $1) AS changes,
                    (SELECT last_mutation_id FROM clients WHERE client_id = $2) AS last,
                    (SELECT data->>'status' FROM entities WHERE entity = 'ticket' AND id = $1) AS status`,
            [ticket, clientId],
          );
          // The create and the status change, each once.
          expect(rows).toEqual([{ changes: '2', last: '2', status: 'in_progress' }]);
        } finally {
          await lock.query('ROLLBACK');
          lock.release();
          stream?.close();
          agent.destroy();
          await (closing ?? server.close());
        }
      },
      30_000,
    );
  });
});
