import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ChangeListener } from '../../src/notifications/change-listener.service';
import type { EnvironmentVariables } from '../../src/config/config';
import { Metrics } from '../../src/observability/metrics';
import { StreamService } from '../../src/notifications/stream.service';
import { testMetrics } from './support';

/** A node-postgres Client in memory: each test decides how its connect and queries answer. */
class FakeClient extends EventEmitter {
  static created: FakeClient[] = [];
  static connect: () => Promise<void> = () => Promise.resolve();
  static query: (sql: string) => Promise<unknown> = () => Promise.resolve({});
  readonly queries: string[] = [];
  ended = false;

  constructor(readonly options: Record<string, unknown>) {
    super();
    FakeClient.created.push(this);
  }

  connect(): Promise<void> {
    return FakeClient.connect();
  }

  query(sql: string): Promise<unknown> {
    this.queries.push(sql);
    return FakeClient.query(sql);
  }

  end(): Promise<void> {
    this.ended = true;
    return Promise.resolve();
  }
}

jest.mock('pg', () => ({ Client: jest.fn((options: Record<string, unknown>) => new FakeClient(options)) }));

const CHECK_MS = 5_000;
const SITE = '0b7f3c1e-2a4d-4e5f-8a6b-7c8d9e0f1a2b';

describe('ChangeListener', () => {
  let streams: { notify: jest.Mock; pokeAll: jest.Mock };
  let listener: ChangeListener;

  const latest = () => {
    const client = FakeClient.created.at(-1);
    if (!client) throw new Error('no client was created');
    return client;
  };

  beforeEach(async () => {
    jest.useFakeTimers();
    for (const level of ['log', 'warn'] as const)
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    FakeClient.created = [];
    FakeClient.connect = () => Promise.resolve();
    FakeClient.query = () => Promise.resolve({});
    streams = { notify: jest.fn(() => 1), pokeAll: jest.fn(() => 2) };
    const moduleRef = await Test.createTestingModule({
      providers: [
        ChangeListener,
        { provide: StreamService, useValue: streams },
        { provide: Metrics, useValue: testMetrics() },
        {
          provide: ConfigService,
          useValue: {
            get: (key: keyof EnvironmentVariables) =>
              ({ DATABASE_URL: 'postgres://u:p@db/fieldsync', LISTEN_HEALTHCHECK_MS: CHECK_MS })[key as string],
          },
        },
      ],
    }).compile();
    listener = moduleRef.get(ChangeListener);
  });

  afterEach(async () => {
    await listener.onModuleDestroy();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('listens on a connection of its own, with bounded waits, and pokes every stream once connected', async () => {
    await listener.onModuleInit();
    expect(listener.listening).toBe(true);
    expect(latest().queries).toEqual(['LISTEN fieldsync_changes']);
    expect(latest().options).toMatchObject({
      application_name: 'fieldsync-server-listen',
      keepAlive: true,
      connectionTimeoutMillis: CHECK_MS,
      query_timeout: CHECK_MS,
    });
    expect(streams.pokeAll).toHaveBeenCalledTimes(1);
  });

  it('pokes the streams of the site a notification names, and ignores what it cannot read', async () => {
    await listener.onModuleInit();
    latest().emit('notification', { channel: 'fieldsync_changes', payload: `${SITE};1764500000000` });
    latest().emit('notification', { channel: 'fieldsync_changes', payload: 'not ours' });
    latest().emit('notification', { channel: 'another_channel', payload: `${SITE};1764500000000` });
    expect(streams.notify.mock.calls).toEqual([[[SITE], 1764500000000]]);
  });

  it('connects again with a new client after an error, and pokes every stream again', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    await listener.onModuleInit();
    const first = latest();
    first.emit('error', new Error('terminating connection due to administrator command'));
    expect(listener.listening).toBe(false);
    expect(first.ended).toBe(true);
    // A notification the lost client still delivers is no longer heard.
    first.emit('notification', { channel: 'fieldsync_changes', payload: `${SITE};1` });
    expect(streams.notify).not.toHaveBeenCalled();

    // Half of the first delay (250 ms), with jitter 0.5.
    await jest.advanceTimersByTimeAsync(124);
    expect(FakeClient.created).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(FakeClient.created).toHaveLength(2);
    expect(listener.listening).toBe(true);
    expect(streams.pokeAll).toHaveBeenCalledTimes(2);
  });

  it('waits longer after each failed attempt, up to ten seconds, and resets once connected', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0.999_999);
    FakeClient.connect = () => Promise.reject(new Error('connection refused'));
    await listener.onModuleInit();
    const delays: number[] = [];
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const before = FakeClient.created.length;
      let waited = 0;
      while (FakeClient.created.length === before) {
        await jest.advanceTimersByTimeAsync(50);
        waited += 50;
      }
      delays.push(waited);
    }
    expect(delays).toEqual([250, 500, 1000, 2000, 4000, 8000, 10_000, 10_000]);

    FakeClient.connect = () => Promise.resolve();
    await jest.advanceTimersByTimeAsync(10_000);
    expect(listener.listening).toBe(true);
    latest().emit('end');
    const before = FakeClient.created.length;
    await jest.advanceTimersByTimeAsync(250);
    expect(FakeClient.created).toHaveLength(before + 1);
  });

  it('replaces a connection whose periodic check fails or takes too long', async () => {
    await listener.onModuleInit();
    const first = latest();
    FakeClient.query = (sql) =>
      sql === 'SELECT 1' ? Promise.reject(new Error('Query read timeout')) : Promise.resolve({});
    await jest.advanceTimersByTimeAsync(CHECK_MS);
    expect(first.queries).toContain('SELECT 1');
    expect(first.ended).toBe(true);
    expect(listener.listening).toBe(false);
    FakeClient.query = () => Promise.resolve({});
    await jest.advanceTimersByTimeAsync(250);
    expect(listener.listening).toBe(true);
  });

  it('stops trying once the application shuts down, even with an attempt pending', async () => {
    FakeClient.connect = () => Promise.reject(new Error('connection refused'));
    await listener.onModuleInit();
    await listener.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(FakeClient.created).toHaveLength(1);
    expect(listener.listening).toBe(false);
  });

  it('closes a connection that completes after the shutdown began', async () => {
    let finish: () => void = () => undefined;
    FakeClient.connect = () => new Promise<void>((resolve) => (finish = resolve));
    const starting = listener.onModuleInit();
    await listener.onModuleDestroy();
    finish();
    await starting;
    expect(latest().ended).toBe(true);
    expect(listener.listening).toBe(false);
    expect(streams.pokeAll).not.toHaveBeenCalled();
  });
});
