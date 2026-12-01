import { randomUUID } from 'node:crypto';
import {
  asClientId,
  HttpTransport,
  MemoryStorage,
  SyncClient,
  type StreamEvent,
  type Transport,
} from '@fieldsync/sync-core';
import { Pool } from 'pg';
import { ChangeListener, LISTENER_APPLICATION_NAME } from '../../src/notifications/change-listener.service';
import { StreamService } from '../../src/notifications/stream.service';
import { startApp, type RunningApp } from '../support/app';
import { createTestDatabase, type TestDatabase } from '../support/database';
import { Fixtures, type TestUser } from '../support/fixtures';
import { describeWithDb } from '../support/integration';
import { eventually, listenOnLoopback, openStream, type OpenStream } from '../support/stream';

/** Short, so that a few of them show a stream alive while nothing else arrives on it. */
const HEARTBEAT_MS = 1_000;

const count = (text: string, event: string) => text.split(`event: ${event}\n`).length - 1;

/**
 * Two server instances on one database. A change is announced in its transaction (NOTIFY) and every
 * instance listens (see ChangeListener), so a stream gets its poke whichever instance applied the
 * change; and an instance whose listening connection was lost pokes all of its streams once it
 * listens again, since it may have missed announcements meanwhile.
 */
describeWithDb('two server instances on one database', () => {
  let database: TestDatabase;
  let pool: Pool;
  let first: RunningApp;
  let second: RunningApp;
  let firstPort: number;
  let secondPort: number;
  let site: string;
  let reader: TestUser;
  let writer: TestUser;
  const clients: SyncClient[] = [];
  const streams: OpenStream[] = [];

  beforeAll(async () => {
    database = await createTestDatabase();
    pool = new Pool({ connectionString: database.url, max: 2 });
    // The forced drop in afterAll can end a connection `pool.end()` has not closed yet; without a
    // listener the pool's 'error' would crash the test process (node-postgres, Pool: events).
    pool.on('error', () => undefined);
    const fixtures = new Fixtures(pool);
    site = await fixtures.site();
    reader = await fixtures.technician(site);
    writer = await fixtures.technician(site);
    const env = { STREAM_HEARTBEAT_MS: String(HEARTBEAT_MS) };
    first = await startApp(database.url, env);
    second = await startApp(database.url, env);
    firstPort = await listenOnLoopback(first.app);
    secondPort = await listenOnLoopback(second.app);
  });

  afterAll(async () => {
    for (const client of clients) client.dispose();
    for (const stream of streams) stream.close();
    await first?.close();
    await second?.close();
    await pool?.end();
    await database?.drop();
  });

  function client(user: TestUser, port: number, options: { live: boolean; events?: StreamEvent['type'][] }) {
    const http = new HttpTransport(`http://127.0.0.1:${port}`, user.token);
    // The client's own transport, with a note of every event its stream delivered to it.
    const transport: Transport = {
      push: (req, init) => http.push(req, init),
      pull: (cursor, clientId, limit, init) => http.pull(cursor, clientId, limit, init),
      snapshot: (req, init) => http.snapshot(req, init),
      stream: (onEvent, init) =>
        http.stream((event) => {
          onEvent(event);
          options.events?.push(event.type);
        }, init),
    };
    const created = new SyncClient({
      clientId: asClientId(randomUUID()),
      transport,
      storage: new MemoryStorage(),
      live: options.live,
    });
    clients.push(created);
    return created;
  }

  async function createTicket(by: SyncClient, title: string): Promise<void> {
    await by.mutate('ticket.create', { id: randomUUID(), siteId: site, title, description: '' });
    await by.sync();
    expect({ status: by.status, pending: by.pendingCount }).toEqual({ status: 'idle', pending: 0 });
  }

  const titles = (of: SyncClient) => of.rows('ticket').map((row) => row.title);

  it('pokes the streams of every instance, whichever instance applied the change', async () => {
    const events: StreamEvent['type'][] = [];
    const a = client(reader, firstPort, { live: true, events });
    // `ready` makes the client sync; a sync asked for after it ends with all of that done.
    expect(await eventually(() => events.includes('ready'), 5_000)).toBe(true);
    await a.sync();
    expect(a.status).toBe('idle');

    // The same user's raw stream on the other instance: it is poked by both instances' changes too.
    const control = await openStream(secondPort, { authorization: `Bearer ${reader.token}` });
    streams.push(control);
    expect(await eventually(() => second.app.get(StreamService).count === 1, 2_000)).toBe(true);

    const before = events.length;
    const since = () => events.slice(before);
    // Written through the second instance: A, whose stream is on the first, is poked and syncs on its own.
    await createTicket(client(writer, secondPort, { live: false }), 'Written through the second instance');
    expect(await eventually(() => titles(a).includes('Written through the second instance'), 5_000)).toBe(true);
    expect(since()).toContain('poke');
    expect(await eventually(() => count(control.text(), 'poke') === 1, 2_000)).toBe(true);

    // And the other way round: a change applied by the first instance pokes the second one's stream.
    await createTicket(client(writer, firstPort, { live: false }), 'Written through the first instance');
    expect(await eventually(() => titles(a).length === 2, 5_000)).toBe(true);
    expect(await eventually(() => count(control.text(), 'poke') === 2, 2_000)).toBe(true);
  }, 20_000);

  it('pokes every stream of an instance once it listens again after losing its connection', async () => {
    const stream = await openStream(firstPort, { authorization: `Bearer ${reader.token}` });
    streams.push(stream);
    expect(await eventually(() => stream.text().includes('event: ready'), 2_000)).toBe(true);
    const listener = first.app.get(ChangeListener);
    expect(listener.listening).toBe(true);
    const poked = count(stream.text(), 'poke');

    // The first instance's listening session (the older of the two) is ended by the database, as a
    // failover or an administrator would; whatever is announced until it listens again does not reach it.
    const ended = await pool.query<{ ended: boolean }>(
      `SELECT pg_terminate_backend(pid) AS ended FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = $1
        ORDER BY backend_start LIMIT 1`,
      [LISTENER_APPLICATION_NAME],
    );
    expect(ended.rows).toEqual([{ ended: true }]);
    expect(await eventually(() => !listener.listening, 2_000)).toBe(true);

    // Once it listens again, its stream is poked although no change was announced: the client pulls
    // and learns of anything it missed.
    expect(await eventually(() => listener.listening, 15_000)).toBe(true);
    expect(await eventually(() => count(stream.text(), 'poke') === poked + 1, 2_000)).toBe(true);
  }, 20_000);
});
