import {
  asLastMutationId,
  asVersion,
  MemoryStorage,
  SyncClient,
  TransportError,
  type PullResponse,
  type PushRequest,
  type PushResponse,
  type SnapshotPage,
  type Transport,
} from '../src';
import { CLIENT_ID } from './support/ids';
import { ManualClock } from './support/manual-clock';

const SITE = '33333333-3333-4333-8333-333333333333';
const ticketId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Answers the first push with 429 and `Retry-After: 30`, then applies every push; records each one. */
class LimitedServer implements Transport {
  readonly pushes: number[][] = [];
  limited = true;

  push(req: PushRequest): Promise<PushResponse> {
    this.pushes.push(req.mutations.map((m) => m.id));
    if (this.limited) {
      this.limited = false;
      return Promise.reject(
        new TransportError(429, 'TOO_MANY_REQUESTS', 'push failed: too many requests', undefined, 30),
      );
    }
    const results = req.mutations.map((m) => ({ id: m.id, status: 'applied' as const }));
    return Promise.resolve({ results, lastMutationId: asLastMutationId(req.mutations.at(-1)?.id ?? 0) });
  }

  pull(cursor: number): Promise<PullResponse> {
    return Promise.resolve({
      changes: [],
      nextCursor: asVersion(cursor),
      hasMore: false,
      lastMutationId: 0,
      head: asVersion(cursor),
      sites: [SITE],
    });
  }

  snapshot(): Promise<SnapshotPage> {
    return Promise.resolve({ watermark: asVersion(0), head: asVersion(0), sites: [SITE], rows: [], next: null });
  }
}

const clients: SyncClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.dispose();
});

function client(transport: Transport, clock: ManualClock): SyncClient {
  // The lowest jitter: every delay is the one the server asked for.
  const c = new SyncClient({ clientId: CLIENT_ID, transport, storage: new MemoryStorage(), clock, random: () => 0 });
  clients.push(c);
  return c;
}

const create = (c: SyncClient, n: number) =>
  c.mutate('ticket.create', { id: ticketId(n), siteId: SITE, title: `t${n}`, description: '' });

describe('a server that asks the client to wait (429 with Retry-After)', () => {
  it('gets no request before the time it asked for, however many changes the user makes meanwhile', async () => {
    const server = new LimitedServer();
    const clock = new ManualClock();
    const c = client(server, clock);
    await create(c, 1);
    await clock.advance(0);
    expect(server.pushes).toEqual([[1]]);
    expect(c.indicator).toBe('offline');

    // The user goes on editing, and the app asks for a sync (as on `online`): nothing is sent yet.
    await clock.advance(10_000);
    await create(c, 2);
    await create(c, 3);
    void c.sync();
    await clock.advance(19_999);
    expect(server.pushes).toEqual([[1]]);

    // Once the time is up, one push sends everything that waited.
    await clock.advance(1);
    expect(server.pushes).toEqual([[1], [1, 2, 3]]);
    expect(c.pendingCount).toBe(0);
    expect(c.indicator).toBe('synced');
  });

  it('still sends what waits when the retry timer fires a moment before the time asked for', async () => {
    // Timers may fire a little early by the clock that tells the time (Node and browsers round them).
    class EarlyClock extends ManualClock {
      override setTimeout(callback: () => void, ms: number) {
        return super.setTimeout(callback, Math.max(0, ms - 1));
      }
    }
    const server = new LimitedServer();
    const clock = new EarlyClock();
    const c = client(server, clock);
    await create(c, 1);
    await clock.advance(0);
    expect(server.pushes).toEqual([[1]]);
    await clock.advance(30_000);
    expect(server.pushes).toEqual([[1], [1]]);
    expect(c.indicator).toBe('synced');
  });

  it('sends a change at once again after the wait is over', async () => {
    const server = new LimitedServer();
    const clock = new ManualClock();
    const c = client(server, clock);
    await create(c, 1);
    await clock.advance(0);
    await clock.advance(30_000);
    expect(server.pushes).toEqual([[1], [1]]);
    await create(c, 2);
    await clock.advance(0);
    expect(server.pushes).toEqual([[1], [1], [2]]);
  });
});
