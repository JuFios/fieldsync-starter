import 'fake-indexeddb/auto';
import {
  asLastMutationId,
  asVersion,
  IdbSyncStorage,
  MemoryStorage,
  RejectionAlreadyResolved,
  SyncClient,
  TabGroup,
  TransportError,
  type Profile,
  type PullResponse,
  type PushRequest,
  type PushResponse,
  type Rejection,
  type SnapshotPage,
  type SyncStorage,
  type Transport,
} from '../src';
import { CLIENT_ID } from './support/ids';
import { ManualClock } from './support/manual-clock';

const NORTH = '11111111-1111-4111-8111-111111111111';
const SOUTH = '22222222-2222-4222-8222-222222222222';
const T1 = 'a0000000-0000-4000-8000-000000000001';

/** Rejects every mutation it is told to; answers `/me` with the sites it serves. */
class RejectingServer implements Transport {
  sites = [NORTH];
  reject: Rejection | undefined = { code: 'NOT_FOUND', message: 'gone' };
  /** Client ids another user owns: their next push gets 403 CLIENT_FORBIDDEN. */
  readonly foreign = new Set<string>();
  readonly pushed: PushRequest[] = [];
  profiles = 0;

  push(req: PushRequest): Promise<PushResponse> {
    if (this.foreign.has(req.clientId)) return Promise.reject(new TransportError(403, 'CLIENT_FORBIDDEN', 'not yours'));
    this.pushed.push(structuredClone(req));
    const results = req.mutations.map((m) =>
      this.reject
        ? { id: m.id, status: 'rejected' as const, ...this.reject }
        : { id: m.id, status: 'applied' as const },
    );
    return Promise.resolve({ results, lastMutationId: asLastMutationId(req.mutations.at(-1)?.id ?? 0) });
  }

  pull(cursor: number): Promise<PullResponse> {
    return Promise.resolve({
      changes: [],
      nextCursor: asVersion(cursor),
      hasMore: false,
      lastMutationId: 0,
      head: asVersion(cursor),
      sites: this.sites,
    });
  }

  snapshot(): Promise<SnapshotPage> {
    return Promise.resolve({ watermark: asVersion(0), head: asVersion(0), sites: this.sites, rows: [], next: null });
  }

  me(): Promise<Profile> {
    this.profiles += 1;
    return Promise.resolve({
      id: 'u1',
      role: 'technician',
      sites: this.sites.map((id) => ({ id, name: id === NORTH ? 'North' : 'South' })),
    });
  }
}

const clients: SyncClient[] = [];
const storages: SyncStorage[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.dispose();
  for (const s of storages.splice(0)) s.close();
});

function client(server: Transport, storage: SyncStorage = new MemoryStorage()) {
  const c = new SyncClient({ clientId: CLIENT_ID, transport: server, storage, live: false });
  clients.push(c);
  return c;
}

let dbs = 0;
async function idb() {
  const name = `rejection-actions-${++dbs}`;
  const storage = await IdbSyncStorage.open(name);
  storages.push(storage);
  return { name, storage };
}

const edit = (title: string) => ({ id: T1, siteId: NORTH, title });

describe('kept rejections', () => {
  it('have a seq of their own, also when a new client id numbers mutations from 1 again', async () => {
    const server = new RejectingServer();
    const c = client(server);
    await c.mutate('ticket.update', edit('a'));
    await c.sync();
    server.foreign.add(CLIENT_ID);
    await c.mutate('ticket.update', edit('b'));
    await c.sync();
    expect(c.clientId).not.toBe(CLIENT_ID);
    expect(c.rejections.map((r) => r.mutation.id)).toEqual([1, 1]);
    expect(new Set(c.rejections.map((r) => r.seq)).size).toBe(2);
  });

  it('are answered by a mutation that removes its rejection in the same write, the stored copy too', async () => {
    const server = new RejectingServer();
    const { name, storage } = await idb();
    const c = client(server, storage);
    await c.mutate('ticket.update', edit('first'));
    await c.mutate('ticket.update', edit('second'));
    await c.sync();
    const [first, second] = c.rejections;
    if (!first || !second) throw new Error('both are rejected');

    server.reject = undefined;
    await c.mutate('ticket.update', edit('again'), { resolves: first.seq });
    expect(c.rejections.map((r) => r.seq)).toEqual([second.seq]);
    expect(c.pendingCount).toBe(1);
    c.dispose();
    storage.close();
    const reopened = await IdbSyncStorage.open(name);
    storages.push(reopened);
    const stored = await reopened.loadQueue();
    expect(stored.rejections.map((r) => r.seq)).toEqual([second.seq]);
    expect(stored.pending.map((q) => q.mutation.args.title)).toEqual(['again']);
  });

  it.each([
    ['IdbSyncStorage', async () => (await idb()).storage],
    ['MemoryStorage', () => Promise.resolve(new MemoryStorage())],
  ])('are answered once when two tabs answer one (%s)', async (_label, open) => {
    const server = new RejectingServer();
    const storage = await open();
    const group = new TabGroup();
    const tab = () => {
      const c = new SyncClient({ clientId: CLIENT_ID, transport: server, storage, tabs: group.tab(), live: false });
      clients.push(c);
      return c;
    };
    const a = tab();
    const b = tab();
    await Promise.all([a.ready, b.ready]);
    await a.mutate('ticket.update', edit('first'));
    await a.sync();
    const [rejection] = a.rejections;
    if (!rejection) throw new Error('rejected');
    await b.sync();
    // The sync the follower asked the leader for has ended.
    await a.sync();
    expect(b.rejections.map((r) => r.seq)).toEqual([rejection.seq]);
    server.reject = undefined;
    server.pushed.length = 0;

    // Both tabs show the rejection; each user click answers it before the other tab hears of it.
    const answers = await Promise.allSettled([
      a.mutate('ticket.update', edit('from a'), { resolves: rejection.seq }),
      b.mutate('ticket.update', edit('from b'), { resolves: rejection.seq }),
    ]);

    expect(answers.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const refused = answers.find((r) => r.status === 'rejected');
    expect(refused?.reason).toBeInstanceOf(RejectionAlreadyResolved);
    // The tabs hear of the queued answer.
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
    // Not a storage failure: neither tab reports an error, and neither shows the rejection.
    for (const c of [a, b]) {
      expect(c.syncError).toBeUndefined();
      expect(c.rejections).toEqual([]);
    }
    await a.sync();
    expect(server.pushed.flatMap((p) => p.mutations.map((m) => m.args.title))).toHaveLength(1);
    expect((await storage.loadQueue()).pending).toEqual([]);
  });

  it('queue nothing and keep the rejection when the write that answers it fails', async () => {
    const server = new RejectingServer();
    const storage = new MemoryStorage();
    const c = client(server, storage);
    await c.mutate('ticket.update', edit('first'));
    await c.sync();
    const [rejection] = c.rejections;
    if (!rejection) throw new Error('rejected');
    jest.spyOn(storage, 'enqueue').mockRejectedValueOnce(new Error('QuotaExceededError'));
    await expect(c.mutate('ticket.update', edit('again'), { resolves: rejection.seq })).rejects.toThrow();
    expect(c.rejections.map((r) => r.seq)).toEqual([rejection.seq]);
    expect((await storage.loadQueue()).rejections.map((r) => r.seq)).toEqual([rejection.seq]);
  });

  it('are dismissed one at a time', async () => {
    const server = new RejectingServer();
    const storage = new MemoryStorage();
    const c = client(server, storage);
    await c.mutate('ticket.update', edit('first'));
    await c.mutate('ticket.update', edit('second'));
    await c.sync();
    const [first, second] = c.rejections;
    if (!first || !second) throw new Error('both are rejected');
    await c.dismissRejection(first.seq);
    expect(c.rejections.map((r) => r.seq)).toEqual([second.seq]);
    expect((await storage.loadQueue()).rejections.map((r) => r.seq)).toEqual([second.seq]);
  });
});

describe('the profile', () => {
  it('is optional for a sync: a failing /me leaves the sync successful and is asked again later', async () => {
    const server = new RejectingServer();
    server.reject = undefined;
    const me = jest.spyOn(server, 'me').mockRejectedValueOnce(new TransportError(503, 'TRANSIENT', 'busy'));
    const clock = new ManualClock();
    const c = new SyncClient({
      clientId: CLIENT_ID,
      transport: server,
      storage: new MemoryStorage(),
      live: false,
      clock,
    });
    clients.push(c);
    await c.sync();
    expect(c.status).toBe('idle');
    expect(c.profile).toBeNull();
    // Not at every sync: once the backoff ceiling has passed, or the sites change.
    await c.sync();
    expect(me).toHaveBeenCalledTimes(1);
    await clock.advance(60_000);
    await c.sync();
    expect(me).toHaveBeenCalledTimes(2);
    expect(c.profile?.sites.map((s) => s.name)).toEqual(['North']);
  });

  it('stops the sync when /me says the token is not accepted', async () => {
    const server = new RejectingServer();
    jest.spyOn(server, 'me').mockRejectedValue(new TransportError(401, 'UNAUTHORIZED', 'no'));
    const c = client(server);
    await c.sync();
    expect(c.status).toBe('unauthorized');
  });

  it('is read at the first sync, kept with the state, and read again only when the sites change', async () => {
    const server = new RejectingServer();
    const { name, storage } = await idb();
    const c = client(server, storage);
    expect(c.profile).toBeNull();
    await c.sync();
    expect(c.profile?.sites).toEqual([{ id: NORTH, name: 'North' }]);
    await c.sync();
    expect(server.profiles).toBe(1);

    server.sites = [NORTH, SOUTH];
    await c.sync();
    expect(server.profiles).toBe(2);
    expect(c.profile?.sites.map((s) => s.name)).toEqual(['North', 'South']);

    c.dispose();
    storage.close();
    const reopened = await IdbSyncStorage.open(name);
    storages.push(reopened);
    const offline = client(new RejectingServer(), reopened);
    await offline.ready;
    expect(offline.profile?.sites.map((s) => s.name)).toEqual(['North', 'South']);
  });
});
