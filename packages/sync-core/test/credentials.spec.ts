import {
  asVersion,
  MemoryStorage,
  SyncClient,
  TransportError,
  type PullResponse,
  type PushRequest,
  type PushResponse,
  type RequestOptions,
  type StreamEvent,
  type Transport,
} from '../src';
import { precondition } from '@fieldsync/test-kit';
import { ManualClock } from './support/manual-clock';
import { CLIENT_ID } from './support/ids';

const SITE = '33333333-3333-4333-8333-333333333333';
const TICKET = '11111111-1111-4111-8111-111111111111';
const settle = () => new Promise((r) => setImmediate(r));

/**
 * A server that accepts the token or refuses it (401, or the answer the test sets), with a stream
 * the test can see opened. Every request is counted.
 */
class TokenServer implements Transport {
  refusal: TransportError | null = new TransportError(401, 'UNAUTHORIZED', 'Unauthorized');
  requests = 0;
  streamsOpened = 0;
  private readonly applied = new Set<number>();

  private check(): void {
    this.requests += 1;
    if (this.refusal) throw this.refusal;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- an answer, or a refusal, as the transport rejects
  async push(req: PushRequest): Promise<PushResponse> {
    this.check();
    for (const m of req.mutations) this.applied.add(m.id);
    return {
      results: req.mutations.map((m) => ({ id: m.id, status: 'applied' as const })),
      lastMutationId: Math.max(0, ...this.applied) as PushResponse['lastMutationId'],
    };
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- as push
  async pull(cursor: number): Promise<PullResponse> {
    this.check();
    return {
      changes: [],
      nextCursor: asVersion(cursor),
      hasMore: false,
      lastMutationId: 0,
      head: asVersion(cursor),
      sites: [SITE],
    };
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- as push
  async snapshot() {
    this.check();
    return { watermark: asVersion(0), head: asVersion(0), sites: [SITE], rows: [], next: null };
  }

  async stream(onEvent: (event: StreamEvent) => void, init?: RequestOptions): Promise<void> {
    this.check();
    this.streamsOpened += 1;
    onEvent({ type: 'ready', heartbeatMs: 3_600_000 });
    // Open until the client closes it.
    await new Promise<void>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });
  }
}

/** Accepts the token, but its first stream is refused with 401 only once the test releases it. */
class LateStreamRefusal extends TokenServer {
  private refuseNext = true;
  /** Whether the first stream request has come in and waits for its answer. */
  waiting = false;
  private readonly refused: Promise<void>;
  private release: () => void = () => undefined;

  constructor() {
    super();
    this.refusal = null;
    this.refused = new Promise<void>((resolve) => {
      this.release = resolve;
    });
  }

  /** Lets the first stream request end with its 401, whenever it came or comes in. */
  refuseNow(): void {
    this.release();
  }

  override async stream(onEvent: (event: StreamEvent) => void, init?: RequestOptions): Promise<void> {
    if (!this.refuseNext) return super.stream(onEvent, init);
    this.refuseNext = false;
    this.waiting = true;
    await this.refused;
    throw new TransportError(401, 'UNAUTHORIZED', 'Unauthorized');
  }
}

const clients: SyncClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.dispose();
});
function client(server: Transport, clock: ManualClock, live = false) {
  const c = new SyncClient({
    clientId: CLIENT_ID,
    transport: server,
    storage: new MemoryStorage(),
    clock,
    live,
    random: () => 0.5,
  });
  clients.push(c);
  return c;
}

/** Task 3.3.3: an honest status. A token the server does not accept is no network failure. */
describe('a token the server does not accept', () => {
  it('shows unauthorized instead of offline, keeps the queue, and does not retry on its own', async () => {
    const server = new TokenServer();
    const clock = new ManualClock();
    const c = client(server, clock);
    await c.mutate('ticket.create', { id: TICKET, siteId: SITE, title: 'Pump', description: '' });
    await c.sync();
    expect({ status: c.status, indicator: c.indicator, error: c.syncError?.status, pending: c.pendingCount }).toEqual({
      status: 'unauthorized',
      indicator: 'unauthorized',
      error: 401,
      pending: 1,
    });
    const seen = server.requests;
    await clock.advance(60 * 60_000);
    await settle();
    expect(server.requests).toBe(seen);
  });

  it('syncs again once the token is accepted, on the next sync the user starts', async () => {
    const server = new TokenServer();
    const clock = new ManualClock();
    const c = client(server, clock);
    await c.mutate('ticket.create', { id: TICKET, siteId: SITE, title: 'Pump', description: '' });
    await c.sync();
    server.refusal = null;
    await c.sync();
    expect({ status: c.status, indicator: c.indicator, pending: c.pendingCount }).toEqual({
      status: 'idle',
      indicator: 'synced',
      pending: 0,
    });
  });

  it('treats a 403 other than for a client id of another user the same way', async () => {
    const server = new TokenServer();
    server.refusal = new TransportError(403, 'FORBIDDEN', 'Forbidden');
    const c = client(server, new ManualClock());
    await c.sync();
    expect(c.indicator).toBe('unauthorized');
  });

  it('does not reopen a stream the server refused, until a sync is accepted', async () => {
    const server = new TokenServer();
    const clock = new ManualClock();
    const c = client(server, clock, true);
    await c.ready;
    await settle();
    expect({ indicator: c.indicator, opened: server.streamsOpened }).toEqual({ indicator: 'unauthorized', opened: 0 });
    const seen = server.requests;
    await clock.advance(60 * 60_000);
    await settle();
    expect(server.requests).toBe(seen);

    server.refusal = null;
    await c.sync();
    await settle();
    expect({ indicator: c.indicator, opened: server.streamsOpened }).toEqual({ indicator: 'synced', opened: 1 });
  });

  it('reconnects with its backoff, and stays synced, when the stream was refused before a sync was accepted', async () => {
    const server = new LateStreamRefusal();
    const clock = new ManualClock();
    const c = client(server, clock, true);
    await c.ready;
    await c.sync();
    await settle();
    precondition(server.waiting, 'the stream request did not start');
    expect(c.indicator).toBe('synced');

    // The answer to the stream's request, sent before that sync, arrives only now.
    server.refuseNow();
    await settle();
    expect(c.indicator).toBe('synced');
    await clock.advance(60_000);
    await settle();
    expect({ indicator: c.indicator, opened: server.streamsOpened }).toEqual({ indicator: 'synced', opened: 1 });
  });
});
