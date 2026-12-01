import { Metrics } from '../../src/observability/metrics';
import { testMetrics } from './support';
import { Logger, type MessageEvent } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { Subscription } from 'rxjs';
import { POKE_WINDOW_MS, StreamService, type StreamClient } from '../../src/notifications/stream.service';

const NORTH = 'site-north';
const SOUTH = 'site-south';
const HEARTBEAT_MS = 10_000;

/**
 * A client of one stream; `stuck` makes its writes back up, `dropped` counts the server closing it,
 * `sites` is what the next access check returns (null: the token is no longer valid), `gone` says
 * the connection has closed without the subscriber being told.
 */
function client(sites: string[], user = 'user-1') {
  const state: { stuck: boolean; dropped: number; sites: string[] | null; checks: number; gone: boolean } = {
    stuck: false,
    dropped: 0,
    sites,
    checks: 0,
    gone: false,
  };
  const stream: StreamClient = {
    user,
    sites: () => {
      state.checks += 1;
      return Promise.resolve(state.sites);
    },
    backedUp: () => state.stuck,
    drop: () => {
      state.dropped += 1;
    },
    gone: () => state.gone,
  };
  return { stream, state };
}

/** Streams a test opened; every one is unsubscribed after the test, so no heartbeat outlives it. */
const opened: Subscription[] = [];

/** Subscribes as Nest does and records the event types and whether the stream ended. */
function listen(service: StreamService, stream: StreamClient) {
  const events: Array<{ type: string | undefined; data: MessageEvent['data'] }> = [];
  const result = { events, completed: false, subscription: undefined as Subscription | undefined };
  result.subscription = service.events(stream).subscribe({
    next: (e) => events.push({ type: e.type, data: e.data }),
    complete: () => (result.completed = true),
  });
  opened.push(result.subscription);
  return result;
}

const types = (l: ReturnType<typeof listen>) => l.events.map((e) => e.type);

describe('StreamService', () => {
  let streams: StreamService;

  beforeEach(async () => {
    jest.useFakeTimers();
    const moduleRef = await Test.createTestingModule({
      providers: [
        StreamService,
        { provide: Metrics, useValue: testMetrics() },
        {
          provide: ConfigService,
          useValue: { get: (key: string) => ({ STREAM_HEARTBEAT_MS: HEARTBEAT_MS, STREAMS_PER_USER: 3 })[key] },
        },
      ],
    }).compile();
    streams = moduleRef.get(StreamService);
  });

  afterEach(() => {
    for (const s of opened.splice(0)) s.unsubscribe();
    jest.useRealTimers();
  });

  describe('events', () => {
    it('ends a stream whose sites cannot be read, without an error for Nest to send, and logs it', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const failing = { ...client([]).stream, sites: () => Promise.reject(new Error('relation does not exist')) };
      const failed: unknown[] = [];
      let completed = false;
      streams.events(failing).subscribe({ error: (e) => failed.push(e), complete: () => (completed = true) });
      await jest.advanceTimersByTimeAsync(0);
      expect({ completed, failed, count: streams.count }).toEqual({ completed: true, failed: [], count: 0 });
      expect(logged).toHaveBeenCalledWith(
        { event: 'stream.failed', err: expect.objectContaining({ message: 'relation does not exist' }) },
        'A notification stream failed',
      );
      logged.mockRestore();
    });

    it('starts with a ready event that carries the heartbeat interval, and counts the stream', async () => {
      const l = listen(streams, client([NORTH]).stream);
      await jest.advanceTimersByTimeAsync(0);
      expect(l.events).toEqual([{ type: 'ready', data: { heartbeatMs: HEARTBEAT_MS } }]);
      expect(streams.count).toBe(1);
    });

    it('removes the stream when the subscriber unsubscribes, as Nest does when the connection closes', async () => {
      const l = listen(streams, client([NORTH]).stream);
      await jest.advanceTimersByTimeAsync(0);
      l.subscription?.unsubscribe();
      expect(streams.count).toBe(0);
      await jest.advanceTimersByTimeAsync(3 * HEARTBEAT_MS);
      expect(types(l)).toEqual(['ready']);
    });

    it('registers nothing when the connection closes before the sites are known', async () => {
      const l = listen(streams, client([NORTH]).stream);
      l.subscription?.unsubscribe();
      await jest.advanceTimersByTimeAsync(0);
      expect(streams.count).toBe(0);
    });

    it('opens nothing, and gives the place back, when the connection closed before the stream started', async () => {
      const { stream, state } = client([NORTH]);
      state.gone = true;
      const l = listen(streams, stream);
      await jest.advanceTimersByTimeAsync(3 * HEARTBEAT_MS);
      expect({ events: types(l), completed: l.completed, count: streams.count, checks: state.checks }).toEqual({
        events: [],
        completed: true,
        count: 0,
        checks: 0,
      });
      expect(streams.countOf('user-1')).toBe(0);
    });

    it('ends a stream at the next heartbeat once its connection has closed unnoticed', async () => {
      const { stream, state } = client([NORTH]);
      const l = listen(streams, stream);
      await jest.advanceTimersByTimeAsync(0);
      state.gone = true;
      await jest.advanceTimersByTimeAsync(HEARTBEAT_MS);
      expect({ events: types(l), completed: l.completed, count: streams.count, checks: state.checks }).toEqual({
        events: ['ready'],
        completed: true,
        count: 0,
        checks: 1,
      });
      expect(streams.countOf('user-1')).toBe(0);
    });

    it('sends a heartbeat every interval while the stream is idle', async () => {
      const l = listen(streams, client([NORTH]).stream);
      await jest.advanceTimersByTimeAsync(HEARTBEAT_MS - 1);
      expect(types(l)).toEqual(['ready']);
      await jest.advanceTimersByTimeAsync(1);
      expect(types(l)).toEqual(['ready', 'heartbeat']);
      await jest.advanceTimersByTimeAsync(2 * HEARTBEAT_MS);
      expect(types(l)).toEqual(['ready', 'heartbeat', 'heartbeat', 'heartbeat']);
    });

    it('drops a client whose writes stay backed up for a whole interval, and only then', async () => {
      const { stream, state } = client([NORTH]);
      const l = listen(streams, stream);
      await jest.advanceTimersByTimeAsync(0);
      state.stuck = true;
      await jest.advanceTimersByTimeAsync(HEARTBEAT_MS);
      expect(state.dropped).toBe(0);
      state.stuck = false;
      await jest.advanceTimersByTimeAsync(HEARTBEAT_MS);
      expect(state.dropped).toBe(0);
      state.stuck = true;
      await jest.advanceTimersByTimeAsync(2 * HEARTBEAT_MS);
      expect(state.dropped).toBe(1);
      expect(types(l)).toEqual(['ready', 'heartbeat']);
    });
  });

  describe('access checks', () => {
    it('checks the access again at every heartbeat, with one query each', async () => {
      const c = client([NORTH]);
      listen(streams, c.stream);
      await jest.advanceTimersByTimeAsync(0);
      expect(c.state.checks).toBe(1);
      await jest.advanceTimersByTimeAsync(3 * HEARTBEAT_MS);
      expect(c.state.checks).toBe(4);
    });

    it('ends the stream once the token no longer signs the user in', async () => {
      const c = client([NORTH]);
      const l = listen(streams, c.stream);
      await jest.advanceTimersByTimeAsync(0);
      c.state.sites = null;
      await jest.advanceTimersByTimeAsync(HEARTBEAT_MS);
      expect({ completed: l.completed, count: streams.count, own: streams.countOf('user-1') }).toEqual({
        completed: true,
        count: 0,
        own: 0,
      });
    });

    it('opens no stream for a token that is no longer valid when the stream starts', async () => {
      const c = client([NORTH]);
      c.state.sites = null;
      const l = listen(streams, c.stream);
      await jest.advanceTimersByTimeAsync(0);
      expect({ completed: l.completed, events: types(l), count: streams.count }).toEqual({
        completed: true,
        events: [],
        count: 0,
      });
    });

    it('pokes a stream whose sites changed, and from then on only for the new sites', async () => {
      const c = client([NORTH]);
      const l = listen(streams, c.stream);
      await jest.advanceTimersByTimeAsync(0);
      c.state.sites = [SOUTH];
      await jest.advanceTimersByTimeAsync(HEARTBEAT_MS);
      expect(types(l)).toEqual(['ready', 'heartbeat', 'poke']);
      await jest.advanceTimersByTimeAsync(POKE_WINDOW_MS);
      streams.notify([NORTH]);
      await jest.advanceTimersByTimeAsync(POKE_WINDOW_MS);
      expect(types(l).filter((t) => t === 'poke')).toHaveLength(1);
      streams.notify([SOUTH]);
      await jest.advanceTimersByTimeAsync(POKE_WINDOW_MS);
      expect(types(l).filter((t) => t === 'poke')).toHaveLength(2);
    });

    it('ends the stream, and logs why, when the access cannot be checked', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const c = client([NORTH]);
      let failing = false;
      const l = listen(streams, {
        ...c.stream,
        sites: () => (failing ? Promise.reject(new Error('connection lost')) : c.stream.sites()),
      });
      await jest.advanceTimersByTimeAsync(0);
      failing = true;
      await jest.advanceTimersByTimeAsync(HEARTBEAT_MS);
      expect(l.completed).toBe(true);
      expect(logged).toHaveBeenCalledWith(
        { event: 'stream.access_check_failed', err: expect.objectContaining({ message: 'connection lost' }) },
        'A notification stream could not check its access',
      );
      logged.mockRestore();
    });
  });

  describe('streams per user', () => {
    it('refuses a stream beyond the limit with 429 before it starts, and counts per user', async () => {
      listen(streams, client([NORTH]).stream);
      listen(streams, client([NORTH]).stream);
      listen(streams, client([NORTH]).stream);
      expect(() => streams.events(client([NORTH]).stream)).toThrow(
        expect.objectContaining({ code: 'TOO_MANY_REQUESTS', retryAfterSeconds: HEARTBEAT_MS / 1000 }) as Error,
      );
      // Another user is not affected.
      listen(streams, client([NORTH], 'user-2').stream);
      await jest.advanceTimersByTimeAsync(0);
      expect([streams.countOf('user-1'), streams.countOf('user-2')]).toEqual([3, 1]);
    });

    it('gives the place back when a stream ends, however it ends', async () => {
      const first = listen(streams, client([NORTH]).stream);
      const ending = client([NORTH]);
      listen(streams, ending.stream);
      await jest.advanceTimersByTimeAsync(0);
      first.subscription?.unsubscribe();
      ending.state.sites = null;
      await jest.advanceTimersByTimeAsync(HEARTBEAT_MS);
      expect(streams.countOf('user-1')).toBe(0);
      for (let i = 0; i < 3; i += 1) listen(streams, client([NORTH]).stream);
      expect(streams.countOf('user-1')).toBe(3);
    });
  });

  describe('notify', () => {
    it('pokes each stream of a changed site, and nobody else', async () => {
      const north = listen(streams, client([NORTH]).stream);
      const south = listen(streams, client([SOUTH]).stream);
      const both = listen(streams, client([NORTH, SOUTH]).stream);
      await jest.advanceTimersByTimeAsync(0);

      streams.notify([NORTH]);
      await jest.advanceTimersByTimeAsync(0);

      expect(types(north)).toEqual(['ready', 'poke']);
      expect(types(south)).toEqual(['ready']);
      expect(types(both)).toEqual(['ready', 'poke']);
    });

    it('sends the first poke at once and merges the rest of a burst into one at the end of the window', async () => {
      const l = listen(streams, client([NORTH]).stream);
      await jest.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 100; i += 1) streams.notify([NORTH]);
      await jest.advanceTimersByTimeAsync(0);
      expect(types(l)).toEqual(['ready', 'poke']);
      await jest.advanceTimersByTimeAsync(POKE_WINDOW_MS);
      expect(types(l)).toEqual(['ready', 'poke', 'poke']);
      await jest.advanceTimersByTimeAsync(10 * POKE_WINDOW_MS);
      expect(types(l)).toEqual(['ready', 'poke', 'poke']);
    });

    it('writes nothing when no stream has the site', async () => {
      const l = listen(streams, client([NORTH]).stream);
      await jest.advanceTimersByTimeAsync(0);
      streams.notify([SOUTH]);
      await jest.advanceTimersByTimeAsync(POKE_WINDOW_MS);
      expect(types(l)).toEqual(['ready']);
    });
  });

  describe('count', () => {
    it('is zero without streams', () => {
      expect(streams.count).toBe(0);
    });
  });

  describe('onModuleDestroy', () => {
    it('ends every open stream, removes it, and ends a new one at once', async () => {
      const open = listen(streams, client([NORTH]).stream);
      await jest.advanceTimersByTimeAsync(0);

      streams.onModuleDestroy();

      expect(open.completed).toBe(true);
      expect(streams.count).toBe(0);
      const late = listen(streams, client([NORTH]).stream);
      await jest.advanceTimersByTimeAsync(0);
      expect(late.completed).toBe(true);
      expect(late.events).toEqual([]);
      expect(streams.count).toBe(0);
    });
  });
});
