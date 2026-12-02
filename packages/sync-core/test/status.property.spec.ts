import fc from 'fast-check';
import {
  asLastMutationId,
  asVersion,
  MemoryStorage,
  SyncClient,
  TabGroup,
  type LastMutationId,
  type RequestOptions,
  type StreamEvent,
  type Transport,
} from '../src';
import { ManualClock } from './support/manual-clock';

const SITE = '33333333-3333-4333-8333-333333333333';
const HEARTBEAT_MS = 15_000;
/**
 * The longest the status may claim contact with a server that is gone (README, 3.3.3): three
 * heartbeats of silence, then the timeout of the sync that follows, 75 s; a second more for the steps
 * the test moves in.
 */
const NOTICED_WITHIN_S = 76;
/**
 * The same for a server that refuses connections: an open stream breaks at once, and one that hung
 * before is given up after three heartbeats; the sync that follows is refused without a wait.
 */
const REFUSAL_NOTICED_WITHIN_S = 46;
/** The longest until a server that is back is found: a request that hangs, the longest backoff, a page. */
const FOUND_WITHIN_S = 95;

const settle = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
};

/** `down`: connections are refused and streams break. `hang`: nothing answers and nothing breaks. */
type Mode = 'up' | 'down' | 'hang';

interface OpenStream {
  onEvent: (event: StreamEvent) => void;
  fail: (err: Error) => void;
  /** Opened or left open while the server hung: no event ever comes, also once the server is back. */
  dead: boolean;
}

/** One server for every tab of a user, with an empty log. */
class Server {
  mode: Mode = 'up';
  private readonly streams = new Set<OpenStream>();
  private last: LastMutationId = 0;

  set(mode: Mode): void {
    this.mode = mode;
    if (mode === 'down') this.breakStreams();
    if (mode === 'hang') for (const stream of this.streams) stream.dead = true;
  }

  breakStreams(): void {
    for (const stream of [...this.streams]) stream.fail(new TypeError('connection reset'));
  }

  heartbeat(): void {
    if (this.mode !== 'up') return;
    for (const stream of this.streams) if (!stream.dead) stream.onEvent({ type: 'heartbeat' });
  }

  private answer<T>(value: () => T, init?: RequestOptions): Promise<T> {
    if (this.mode === 'up') return Promise.resolve(value());
    if (this.mode === 'down') return Promise.reject(new TypeError('connection refused'));
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });
  }

  transport(): Transport {
    return {
      push: (req, init) =>
        this.answer(() => {
          this.last = asLastMutationId(Math.max(this.last, ...req.mutations.map((m) => m.id)));
          return {
            results: req.mutations.map((m) => ({ id: m.id, status: 'applied' as const })),
            lastMutationId: this.last,
          };
        }, init),
      pull: (cursor, _clientId, _limit, init) =>
        this.answer(
          () => ({
            changes: [],
            nextCursor: asVersion(cursor),
            hasMore: false,
            lastMutationId: this.last,
            head: asVersion(cursor),
            sites: [SITE],
          }),
          init,
        ),
      snapshot: (_request, init) =>
        this.answer(() => ({ watermark: asVersion(0), head: asVersion(0), sites: [SITE], rows: [], next: null }), init),
      stream: (onEvent, init) =>
        new Promise<void>((_resolve, reject) => {
          if (this.mode === 'down') {
            reject(new TypeError('connection refused'));
            return;
          }
          const stream: OpenStream = {
            onEvent,
            fail: (err) => {
              this.streams.delete(stream);
              reject(err);
            },
            dead: this.mode === 'hang',
          };
          this.streams.add(stream);
          init?.signal?.addEventListener('abort', () => stream.fail(new Error('aborted')));
          if (!stream.dead) queueMicrotask(() => onEvent({ type: 'ready', heartbeatMs: HEARTBEAT_MS }));
        }),
    };
  }
}

type Step =
  | { kind: 'server'; mode: Mode }
  | { kind: 'break-streams' }
  | { kind: 'wait'; seconds: number }
  | { kind: 'open' }
  | { kind: 'close'; tab: number }
  | { kind: 'mutate'; tab: number }
  | { kind: 'sync'; tab: number };

const tabIndex = fc.nat(2);
const step: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({ kind: fc.constant('server' as const), mode: fc.constantFrom<Mode>('up', 'down', 'hang') }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: 'break-streams' as const }) },
  {
    weight: 6,
    arbitrary: fc.record({ kind: fc.constant('wait' as const), seconds: fc.constantFrom(1, 3, 10, 31, 50, 80, 170) }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: 'open' as const }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('close' as const), tab: tabIndex }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('mutate' as const), tab: tabIndex }) },
  // The browser's `online` and `offline` events and the user's own actions ask for a sync.
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('sync' as const), tab: tabIndex }) },
);

describe('the status of every tab', () => {
  it('never claims contact with a server that is gone for longer than the bound, and finds it again', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 2, maxLength: 18 }),
        // The jitter of every backoff; never near zero, which would retry without time passing.
        fc.double({ min: 0.05, max: 0.999, noNaN: true }),
        async (steps, jitter) => {
          const server = new Server();
          const clock = new ManualClock();
          const start = clock.now();
          const seconds = () => Math.round((clock.now() - start) / 1000);
          const storage = new MemoryStorage();
          const group = new TabGroup();
          const tabs: Array<{ client: SyncClient; openedAt: number }> = [];
          const open = async () => {
            const client = new SyncClient({
              transport: server.transport(),
              storage,
              clock,
              tabs: group.tab(),
              random: () => jitter,
            });
            tabs.push({ client, openedAt: seconds() });
            void client.sync();
            await settle();
          };
          /** Since when the server is reachable, or not. */
          let since = 0;
          /** When a tab, perhaps the leading one, was last closed. */
          let leadChanged = -Infinity;
          /** Since when it is in its mode. */
          let inMode = 0;
          const check = () => {
            for (const { client, openedAt } of tabs) {
              const lasted = seconds() - Math.max(since, openedAt);
              const claims = { indicator: client.indicator, server: server.mode, lasted };
              const refused = server.mode === 'down' ? seconds() - Math.max(inMode, openedAt) : 0;
              if (refused > REFUSAL_NOTICED_WITHIN_S || (server.mode !== 'up' && lasted > NOTICED_WITHIN_S)) {
                // A tab that has just taken the lead is trying: it says so until its first request ends.
                const trying = seconds() - leadChanged <= 31;
                expect(trying ? ['offline', 'connecting'] : ['offline']).toContain(claims.indicator);
              }
              if (server.mode === 'up' && lasted > FOUND_WITHIN_S) {
                expect(claims).toMatchObject({ indicator: 'synced' });
              }
            }
          };
          const pick = (i: number) => tabs[i % tabs.length]?.client;
          try {
            await open();
            for (const s of steps) {
              switch (s.kind) {
                case 'server':
                  if ((s.mode === 'up') !== (server.mode === 'up')) since = seconds();
                  if (s.mode !== server.mode) inMode = seconds();
                  server.set(s.mode);
                  break;
                case 'break-streams':
                  server.breakStreams();
                  break;
                case 'open':
                  if (tabs.length < 3) await open();
                  break;
                case 'close':
                  if (tabs.length > 1) {
                    tabs.splice(s.tab % tabs.length, 1)[0]?.client.dispose();
                    leadChanged = seconds();
                  }
                  break;
                case 'mutate':
                  await pick(s.tab)?.mutate('ticket.delete', {
                    id: '00000000-0000-4000-8000-000000000001',
                    siteId: SITE,
                  });
                  break;
                case 'sync':
                  void pick(s.tab)?.sync();
                  break;
                case 'wait':
                  for (let i = 0; i < s.seconds; i += 1) {
                    await clock.advance(1_000);
                    if ((seconds() * 1_000) % HEARTBEAT_MS === 0) server.heartbeat();
                    await settle();
                    check();
                  }
              }
              await settle();
            }
          } finally {
            for (const { client } of tabs) client.dispose();
          }
        },
      ),
      { numRuns: Number(process.env.STATUS_RUNS ?? 300) },
    );
  }, 120_000);
});
