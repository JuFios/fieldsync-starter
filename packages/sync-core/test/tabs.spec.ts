import fc from 'fast-check';
import {
  asVersion,
  isTabMessage,
  MemoryStorage,
  SyncClient,
  TabGroup,
  TransportError,
  type PullResponse,
  type PushRequest,
  type PushResponse,
  type Transport,
  type LastMutationId,
} from '../src';
import { CLIENT_ID } from './support/ids';

const SITE = '33333333-3333-4333-8333-333333333333';
let ticketCount = 0;
const newTicket = () => `00000000-0000-4000-8000-${String((ticketCount += 1)).padStart(12, '0')}`;
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
};

/**
 * The server's push contract, strictly: per client id, the next id is applied, a lower one is a
 * duplicate, a higher one is a gap (409). Records every application.
 */
class StrictServer {
  readonly applied: Array<{ clientId: string; id: number; title: unknown }> = [];
  readonly requests: string[] = [];
  /** Pushes refused for a gap in the ids: two tabs sending one client's queue at once. */
  gaps = 0;
  /** Requests from a tab that did not lead when it sent them. */
  fromFollowers = 0;
  private readonly last = new Map<string, LastMutationId>();

  transport(tab: string, leads: () => boolean = () => true): Transport {
    const sent = (kind: string) => {
      this.requests.push(`${tab}:${kind}`);
      if (!leads()) this.fromFollowers += 1;
    };
    return {
      push: (req: PushRequest): Promise<PushResponse> => {
        sent('push');
        const results: PushResponse['results'] = [];
        for (const m of req.mutations) {
          const last = this.last.get(req.clientId) ?? 0;
          if (m.id <= last) {
            results.push({ id: m.id, status: 'duplicate' });
            continue;
          }
          if (m.id !== last + 1) {
            this.gaps += 1;
            return Promise.reject(new TransportError(409, 'MUTATION_OUT_OF_ORDER', 'gap', { expected: last + 1 }));
          }
          this.last.set(req.clientId, m.id);
          this.applied.push({ clientId: req.clientId, id: m.id, title: m.args.title });
          results.push({ id: m.id, status: 'applied' });
        }
        return Promise.resolve({ results, lastMutationId: this.last.get(req.clientId) ?? 0 });
      },
      pull: (cursor, clientId): Promise<PullResponse> => {
        sent('pull');
        return Promise.resolve({
          changes: [],
          nextCursor: asVersion(cursor),
          hasMore: false,
          lastMutationId: this.last.get(clientId) ?? 0,
          head: asVersion(cursor),
          sites: [SITE],
        });
      },
      snapshot: () =>
        Promise.resolve({ watermark: asVersion(0), head: asVersion(0), sites: [SITE], rows: [], next: null }),
    };
  }
}

const clients: SyncClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.dispose();
});
function tab(name: string, server: StrictServer, storage: MemoryStorage, group: TabGroup): SyncClient {
  // The server checks that a request comes from the tab that leads at that moment.
  const self: { client?: SyncClient } = {};
  const transport = server.transport(name, () => self.client?.isLeader ?? false);
  const c = new SyncClient({ clientId: CLIENT_ID, transport, storage, tabs: group.tab(), live: false });
  self.client = c;
  clients.push(c);
  return c;
}

describe('tabs of one user', () => {
  it('lets only the leader talk to the server; it sends what a follower queues', async () => {
    const server = new StrictServer();
    const storage = new MemoryStorage();
    const group = new TabGroup();
    const a = tab('a', server, storage, group);
    const b = tab('b', server, storage, group);
    await Promise.all([a.ready, b.ready]);
    expect([a.isLeader, b.isLeader]).toEqual([true, false]);

    await b.mutate('ticket.create', { id: newTicket(), siteId: SITE, title: 'from b', description: '' });
    await b.sync();
    await settle();

    expect(server.applied.map((m) => m.title)).toEqual(['from b']);
    expect(server.requests.every((r) => r.startsWith('a:'))).toBe(true);
    // The follower reads what the leader stored: its queue is empty too.
    expect(b.pendingCount).toBe(0);
    expect(b.status).toBe('idle');
  });

  it('shows a new tab as connecting until the leader tells it that the server was reached', async () => {
    const server = new StrictServer();
    const storage = new MemoryStorage();
    const group = new TabGroup();
    const a = tab('a', server, storage, group);
    await a.sync();
    expect(a.indicator).toBe('synced');
    const b = tab('b', server, storage, group);
    await b.ready;
    expect(b.indicator).toBe('connecting');
    await b.sync();
    await settle();
    expect(b.indicator).toBe('synced');
  });

  it('hands over to the next tab when the leader goes away, which sends what waits', async () => {
    const server = new StrictServer();
    const storage = new MemoryStorage();
    const group = new TabGroup();
    const a = tab('a', server, storage, group);
    const b = tab('b', server, storage, group);
    await Promise.all([a.ready, b.ready]);
    a.dispose(); // the leading tab closes (or crashes)
    await b.mutate('ticket.create', { id: newTicket(), siteId: SITE, title: 'after the leader left', description: '' });
    await settle();
    expect(b.isLeader).toBe(true);
    await b.sync();
    expect(server.applied.map((m) => m.title)).toEqual(['after the leader left']);
    expect(server.requests.some((r) => r.startsWith('b:'))).toBe(true);
  });

  it('says that it is connecting when it takes the lead, until it has reached the server itself', async () => {
    const server = new StrictServer();
    const storage = new MemoryStorage();
    const group = new TabGroup();
    const a = tab('a', server, storage, group);
    await a.sync();
    let answer: () => void = () => undefined;
    const held = server.transport('b');
    const b = new SyncClient({
      transport: {
        ...held,
        pull: (...args) => new Promise<void>((resolve) => (answer = resolve)).then(() => held.pull(...args)),
      },
      storage,
      tabs: group.tab(),
      live: false,
    });
    clients.push(b);
    await b.sync();
    await settle();
    expect(b.indicator).toBe('synced');
    a.dispose();
    await settle();
    expect({ leads: b.isLeader, indicator: b.indicator }).toEqual({ leads: true, indicator: 'connecting' });
    answer();
    await settle();
    expect(b.indicator).toBe('synced');
  });

  it("shows the leader's queued mutation in the other tabs while the leader cannot send it", async () => {
    const storage = new MemoryStorage();
    const group = new TabGroup();
    const offline = (): Promise<never> => Promise.reject(new Error('offline'));
    const open = () => {
      const c = new SyncClient({
        clientId: CLIENT_ID,
        transport: { push: offline, pull: offline, snapshot: offline },
        storage,
        tabs: group.tab(),
        live: false,
      });
      clients.push(c);
      return c;
    };
    const a = open();
    const b = open();
    await Promise.all([a.ready, b.ready]);
    expect([a.isLeader, b.isLeader]).toEqual([true, false]);

    const id = newTicket();
    await a.mutate('ticket.create', { id, siteId: SITE, title: 'queued offline', description: '' });
    await settle();

    // Nothing is synced, so no sync commits and tells the other tabs; the mutation alone must.
    expect(a.status).toBe('offline');
    expect(b.pendingCount).toBe(1);
    expect(b.view().get(`ticket/${id}`)).toMatchObject({ title: 'queued offline' });
  });

  it('sends what another tab queued before it is told of it, so the server sees no gap in the ids', async () => {
    const server = new StrictServer();
    const storage = new MemoryStorage();
    const group = new TabGroup();
    const a = tab('a', server, storage, group);
    // Messages between tabs arrive later than the writes they tell of; these never arrive.
    const unheard = group.tab();
    unheard.post = () => undefined;
    const b = new SyncClient({ transport: server.transport('b'), storage, tabs: unheard, live: false });
    clients.push(b);
    await Promise.all([a.ready, b.ready]);
    await a.sync();

    await b.mutate('ticket.create', { id: newTicket(), siteId: SITE, title: 'from b', description: '' });
    await a.mutate('ticket.create', { id: newTicket(), siteId: SITE, title: 'from a', description: '' });
    await settle();

    expect(server.applied.map((m) => m.title)).toEqual(['from b', 'from a']);
    expect(server.gaps).toBe(0);
  });

  it('keeps a mutation it queues while a read of the queue it started before is under way', async () => {
    const server = new StrictServer();
    /** Holds the next read of the queue until `release`, with what it read before the hold. */
    class HeldReads extends MemoryStorage {
      release: (() => void) | undefined;
      hold = false;
      override loadQueue(): ReturnType<MemoryStorage['loadQueue']> {
        const read = super.loadQueue();
        if (!this.hold) return read;
        this.hold = false;
        return new Promise((resolve) => (this.release = () => resolve(read)));
      }
    }
    const storage = new HeldReads();
    const a = tab('a', server, storage, new TabGroup());
    await a.ready;
    await a.sync();

    storage.hold = true;
    const sync = a.sync(); // its push reads the queue, empty yet
    await settle();
    const id = newTicket();
    await a.mutate('ticket.create', { id, siteId: SITE, title: 'during the read', description: '' });
    expect(a.pendingCount).toBe(1);
    storage.release?.();
    await sync;
    await settle();

    // The read that started before the mutation was stored does not hide it: it is sent.
    expect(server.applied.map((m) => m.title)).toEqual(['during the read']);
    expect(a.pendingCount).toBe(0);
    expect((await storage.loadQueue()).pending).toEqual([]);
  });

  it('never loses or repeats a mutation, whatever the tabs do in whatever order', async () => {
    type Step =
      { kind: 'mutate'; tab: number } | { kind: 'sync'; tab: number } | { kind: 'close-leader' } | { kind: 'open' };
    const step: fc.Arbitrary<Step> = fc.oneof(
      { weight: 5, arbitrary: fc.record({ kind: fc.constant('mutate' as const), tab: fc.nat(3) }) },
      { weight: 3, arbitrary: fc.record({ kind: fc.constant('sync' as const), tab: fc.nat(3) }) },
      { weight: 1, arbitrary: fc.constant({ kind: 'close-leader' as const }) },
      { weight: 1, arbitrary: fc.constant({ kind: 'open' as const }) },
    );
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 40 }), async (steps) => {
        const server = new StrictServer();
        const storage = new MemoryStorage();
        const group = new TabGroup();
        let opened = 0;
        const open = () => tab(`t${(opened += 1)}`, server, storage, group);
        const tabs = [open(), open(), open()];
        const titles: string[] = [];
        const work: Array<Promise<unknown>> = [];
        const closed = new Set<SyncClient>();
        const alive = () => tabs.filter((t) => !closed.has(t));
        for (const s of steps) {
          const live = alive();
          if (s.kind === 'mutate' && live.length > 0) {
            const t = live[s.tab % live.length] as SyncClient;
            const title = `m${work.length}`;
            // Not awaited: tabs act at the same time, as a user with two windows does. Only a mutate
            // that resolved queued its mutation (one in a tab closed meanwhile rejects, queueing nothing).
            work.push(
              t.mutate('ticket.create', { id: newTicket(), siteId: SITE, title, description: '' }).then(
                () => titles.push(title),
                () => undefined,
              ),
            );
          } else if (s.kind === 'sync' && live.length > 0) {
            void (live[s.tab % live.length] as SyncClient).sync();
          } else if (s.kind === 'close-leader') {
            const leader = live.find((t) => t.isLeader);
            if (leader) {
              leader.dispose();
              closed.add(leader);
            }
          } else if (s.kind === 'open') {
            const t = open();
            await t.ready;
            tabs.push(t);
          }
          if (s.kind !== 'mutate' && s.kind !== 'sync') await settle();
        }
        await Promise.all(work);
        await settle();
        // Heal: a tab is open and syncs until the queue is empty.
        const survivor = alive()[0] ?? open();
        if (!tabs.includes(survivor)) tabs.push(survivor);
        await survivor.ready;
        await settle();
        for (let i = 0; i < 5 && (await storage.load()).pending.length > 0; i += 1) {
          for (const t of alive()) await t.sync();
          await survivor.sync();
          await settle();
        }
        expect(server.applied.map((m) => m.title).sort()).toEqual([...titles].sort());
        // One tab talks to the server at a time, so it never sees a gap in the ids either.
        expect({ gaps: server.gaps, fromFollowers: server.fromFollowers }).toEqual({ gaps: 0, fromFollowers: 0 });
        for (const t of tabs) t.dispose();
      }),
      { numRuns: 60 },
    );
  });
});

describe('isTabMessage', () => {
  it.each([
    [{ kind: 'enqueued' }, true],
    [{ kind: 'changed' }, true],
    [{ kind: 'sync' }, true],
    [{ kind: 'status', status: 'idle', error: null }, true],
    [{ kind: 'status', status: 'offline', error: { status: 0, code: 'NETWORK' } }, true],
    [{ kind: 'status', status: 1, error: null }, false],
    [{ kind: 'status', status: 'idle', error: { code: 1 } }, false],
    [{ kind: 'token', token: 'x' }, false],
    [null, false],
    ['changed', false],
  ])('%j is %s', (value, expected) => {
    expect(isTabMessage(value)).toBe(expected);
  });
});
