import 'fake-indexeddb/auto';
import {
  asLastMutationId,
  asVersion,
  IdbSyncStorage,
  MAX_SNAPSHOT_SITES,
  MemoryStorage,
  SyncClient,
  TransportError,
  type Change,
  type ClientId,
  type PullResponse,
  type PushRequest,
  type PushResponse,
  type Rejection,
  type Row,
  type SnapshotPage,
  type SnapshotRequest,
  type SyncStorage,
  type Transport,
  RESET_REQUIRED,
  WITHHELD_REJECTION_MESSAGE,
} from '../src';
import { CLIENT_ID } from './support/ids';

const NORTH = '11111111-1111-4111-8111-111111111111';
const SOUTH = '22222222-2222-4222-8222-222222222222';
const T1 = 'a0000000-0000-4000-8000-000000000001';
const T2 = 'a0000000-0000-4000-8000-000000000002';
const P1 = 'b0000000-0000-4000-8000-000000000001';

const ticket = (id: string, siteId: string, title = 't'): Row => ({ id, siteId, title, status: 'open' });
const part = (id: string, ticketId: string, siteId: string): Row => ({
  id,
  ticketId,
  siteId,
  name: 'Seal',
  quantity: 1,
});

/**
 * A server in memory with a change log, live rows and the user's access, answering as the real one:
 * pulls and snapshot pages hold rows of accessible sites only and list those sites.
 */
class AccessServer implements Transport {
  sites: string[] = [NORTH];
  readonly log: Change[] = [];
  readonly rows = new Map<string, { entity: 'ticket' | 'part'; row: Row }>();
  readonly snapshots: SnapshotRequest[] = [];
  readonly pushes: PushRequest[] = [];
  /** Fails the next snapshot request (an interrupted load). */
  failSnapshot = false;
  /** Called before a pull is answered, to change the server between the requests of one sync. */
  beforePull: (cursor: number) => void = () => undefined;
  /** Client ids another user owns. */
  readonly foreign = new Set<string>();
  /** Answers the next pull with 410 RESET_REQUIRED (the client's cursor fell behind the log). */
  resetNextPull = false;
  /** Why a pushed mutation is rejected; by default every one is applied. */
  reject: ((m: PushRequest['mutations'][number]) => Rejection) | undefined;

  write(entity: 'ticket' | 'part', row: Row): void {
    const id = String(row.id);
    const key = `${entity}/${id}`;
    const before = this.rows.get(key)?.row;
    if (before && before.siteId !== row.siteId) this.append(entity, id, String(before.siteId), null);
    this.rows.set(key, { entity, row });
    this.append(entity, id, String(row.siteId), row);
  }

  remove(entity: 'ticket' | 'part', id: string): void {
    const before = this.rows.get(`${entity}/${id}`)?.row;
    if (!before) return;
    this.rows.delete(`${entity}/${id}`);
    this.append(entity, id, String(before.siteId), null);
  }

  private append(entity: 'ticket' | 'part', id: string, siteId: string, data: Row | null): void {
    const version = asVersion(this.log.length + 1);
    this.log.push({ version, entity, id, siteId, op: data ? 'put' : 'del', data });
  }

  get head() {
    return asVersion(this.log.length);
  }

  push(req: PushRequest): Promise<PushResponse> {
    this.pushes.push(structuredClone(req));
    if (this.foreign.has(req.clientId)) return Promise.reject(new TransportError(403, 'CLIENT_FORBIDDEN', 'not yours'));
    const results = req.mutations.map((m) => {
      const rejection = this.reject?.(m);
      return rejection
        ? { id: m.id, status: 'rejected' as const, ...rejection }
        : { id: m.id, status: 'applied' as const };
    });
    return Promise.resolve({ results, lastMutationId: asLastMutationId(req.mutations.at(-1)?.id ?? 0) });
  }

  pull(cursor: number, clientId: ClientId): Promise<PullResponse> {
    if (this.foreign.has(clientId)) return Promise.reject(new TransportError(403, 'CLIENT_FORBIDDEN', 'not yours'));
    this.beforePull(cursor);
    if (this.resetNextPull) {
      this.resetNextPull = false;
      return Promise.reject(new TransportError(410, RESET_REQUIRED, 'reset'));
    }
    const live = new Set(this.sites);
    const changes = this.log.filter((c) => c.version > cursor && live.has(c.siteId));
    return Promise.resolve({
      changes,
      nextCursor: asVersion(Math.max(cursor, this.head)),
      hasMore: false,
      lastMutationId: 0,
      head: this.head,
      sites: [...this.sites].sort(),
    });
  }

  snapshot(req: SnapshotRequest): Promise<SnapshotPage> {
    this.snapshots.push(structuredClone(req));
    if (this.failSnapshot) {
      this.failSnapshot = false;
      return Promise.reject(new TransportError(0, 'NETWORK', 'cut'));
    }
    const read = this.sites.filter((s) => req.sites === undefined || req.sites.includes(s));
    const rows = [...this.rows.values()]
      .filter(({ row }) => read.includes(String(row.siteId)))
      .map(({ entity, row }) => ({ entity, id: String(row.id), siteId: String(row.siteId), data: row }));
    return Promise.resolve({
      watermark: req.watermark ?? this.head,
      head: this.head,
      rows,
      next: null,
      sites: [...this.sites].sort(),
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
async function idb(name = `sites-${++dbs}`) {
  const s = await IdbSyncStorage.open(name);
  storages.push(s);
  return { name, storage: s };
}

const titles = (c: SyncClient) =>
  c
    .rows('ticket')
    .map((t) => `${String(t.siteId)}:${String(t.title)}`)
    .sort();

describe('partial replication in the client', () => {
  it('drops every row of a site once a pull no longer lists it, the stored ones too', async () => {
    const server = new AccessServer();
    server.sites = [NORTH, SOUTH];
    server.write('ticket', ticket(T1, NORTH, 'north'));
    server.write('ticket', ticket(T2, SOUTH, 'south'));
    server.write('part', part(P1, T2, SOUTH));
    const { name, storage } = await idb();
    const c = client(server, storage);
    await c.sync();
    expect(titles(c)).toEqual([`${NORTH}:north`, `${SOUTH}:south`]);

    server.sites = [NORTH];
    await c.sync();
    expect(titles(c)).toEqual([`${NORTH}:north`]);
    expect(c.rows('part')).toEqual([]);
    c.dispose();
    storage.close();
    // After a reload too: the purge was stored with the page.
    const reopened = await IdbSyncStorage.open(name);
    storages.push(reopened);
    const state = await reopened.load();
    expect([...state.base.keys()]).toEqual([`ticket/${T1}`]);
    expect(state.meta.sites).toEqual([NORTH]);
  });

  it('keeps a ticket moved to another site of the user in the same page that revokes its old site', async () => {
    const server = new AccessServer();
    server.sites = [NORTH, SOUTH];
    server.write('ticket', ticket(T1, NORTH, 'moving'));
    const { name, storage } = await idb();
    const c = client(server, storage);
    await c.sync();
    // One page: del in North, put in South, and North revoked.
    server.write('ticket', ticket(T1, SOUTH, 'moving'));
    server.sites = [SOUTH];
    await c.sync();
    expect(titles(c)).toEqual([`${SOUTH}:moving`]);
    c.dispose();
    storage.close();
    const reopened = await IdbSyncStorage.open(name);
    storages.push(reopened);
    expect([...(await reopened.load()).base]).toEqual([[`ticket/${T1}`, ticket(T1, SOUTH, 'moving')]]);
  });

  it('drops a ticket moved to a site the user cannot access', async () => {
    const server = new AccessServer();
    server.write('ticket', ticket(T1, NORTH));
    const c = client(server);
    await c.sync();
    server.write('ticket', ticket(T1, SOUTH));
    await c.sync();
    expect(c.rows('ticket')).toEqual([]);
  });

  it('loads a granted site with a snapshot of that site only, and changes made while it loads', async () => {
    const server = new AccessServer();
    server.write('ticket', ticket(T1, NORTH, 'north'));
    server.write('ticket', ticket(T2, SOUTH, 'old'));
    const c = client(server);
    await c.sync();
    expect(titles(c)).toEqual([`${NORTH}:north`]);

    server.sites = [NORTH, SOUTH];
    let pulls = 0;
    server.beforePull = () => {
      // Edited after the snapshot of South was read: the tail brings the change.
      if (++pulls === 2) server.write('ticket', ticket(T2, SOUTH, 'new'));
    };
    await c.sync();
    expect(server.snapshots.at(-1)).toMatchObject({ sites: [SOUTH] });
    // Installed by the sync that found the grant, with the change made while it loaded.
    expect(titles(c)).toEqual([`${NORTH}:north`, `${SOUTH}:new`]);
  });

  it('stores nothing of a granted site whose load is interrupted, and loads it at the next sync', async () => {
    const server = new AccessServer();
    server.write('ticket', ticket(T2, SOUTH, 'south'));
    const storage = new MemoryStorage();
    const c = client(server, storage);
    await c.sync();
    server.sites = [NORTH, SOUTH];
    // A change of South after the client's cursor: in the pull, but South is not loaded yet, so the
    // client shows none of it rather than part of the site.
    server.write('ticket', ticket(T1, SOUTH, 'later'));
    server.failSnapshot = true;
    await c.sync();
    expect(c.rows('ticket')).toEqual([]);
    expect((await storage.load()).meta.sites).toEqual([NORTH]);
    await c.sync();
    expect(titles(c)).toEqual([`${SOUTH}:later`, `${SOUTH}:south`]);
    expect((await storage.load()).meta.sites).toEqual([NORTH, SOUTH]);
  });

  it('reloads everything when more sites are granted than one snapshot request may name', async () => {
    const server = new AccessServer();
    const c = client(server);
    await c.sync();
    const many = Array.from(
      { length: MAX_SNAPSHOT_SITES + 1 },
      (_, i) => `c0000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    server.sites = [NORTH, ...many];
    await c.sync();
    expect(server.snapshots.at(-1)).toEqual({ limit: 500 });
  });

  it("withholds the server's reason for a kept rejection once its site is revoked, the stored copy too", async () => {
    const server = new AccessServer();
    server.sites = [NORTH, SOUTH];
    server.write('ticket', ticket(T1, NORTH, 'north'));
    server.write('ticket', ticket(T2, SOUTH, 'south'));
    server.write('part', part(P1, T2, SOUTH));
    const { name, storage } = await idb();
    const c = client(server, storage);
    await c.sync();
    // Rejections that name values of the rows as they are on the server.
    server.reject = (m) =>
      m.name === 'part.adjust'
        ? { code: 'NEGATIVE_QUANTITY', message: 'only 1 left', details: { quantity: 1, delta: -2 } }
        : {
            code: 'FIELD_CONFLICT',
            message: `title is now "${m.args.id === T1 ? 'north secret' : 'south secret'}"`,
            details: { fields: [{ field: 'title', current: 'secret', yours: 'mine' }] },
          };
    await c.mutate('ticket.update', { id: T1, siteId: NORTH, title: 'mine' });
    await c.mutate('ticket.update', { id: T2, siteId: SOUTH, title: 'mine' });
    // Its arguments name a site the user keeps: the part's own row says where it is.
    await c.mutate('part.adjust', { id: P1, siteId: NORTH, delta: -2 });
    await c.sync();
    expect(c.rejections.map((r) => r.details !== undefined)).toEqual([true, true, true]);

    server.sites = [NORTH];
    await c.sync();
    const withheld = { message: WITHHELD_REJECTION_MESSAGE, details: undefined };
    const expected = [
      { code: 'FIELD_CONFLICT', message: 'title is now "north secret"', details: expect.anything() },
      { code: 'FIELD_CONFLICT', ...withheld },
      { code: 'NEGATIVE_QUANTITY', ...withheld },
    ];
    const reasons = (rs: readonly Rejection[]) => rs.map(({ code, message, details }) => ({ code, message, details }));
    expect(reasons(c.rejections)).toEqual(expected);
    expect(c.rejections.map((r) => r.mutation.name)).toEqual(['ticket.update', 'ticket.update', 'part.adjust']);
    c.dispose();
    storage.close();
    const reopened = await IdbSyncStorage.open(name);
    storages.push(reopened);
    const { rejections } = await reopened.loadQueue();
    expect(reasons(rejections)).toEqual(expected);
  });

  it('withholds the reason too when the revocation arrives with a snapshot (a reset)', async () => {
    const server = new AccessServer();
    server.sites = [NORTH, SOUTH];
    server.write('ticket', ticket(T2, SOUTH, 'south'));
    const { storage } = await idb();
    const c = client(server, storage);
    await c.sync();
    server.reject = () => ({
      code: 'FIELD_CONFLICT',
      message: 'title is now "south secret"',
      details: { fields: [{ field: 'title', current: 'south secret', yours: 'mine' }] },
    });
    await c.mutate('ticket.update', { id: T2, siteId: SOUTH, title: 'mine' });
    await c.sync();
    expect(c.rejections[0]?.details).toBeDefined();

    server.sites = [NORTH];
    server.resetNextPull = true;
    await c.sync();
    expect(c.rows('ticket')).toEqual([]);
    expect(c.rejections.map(({ message, details }) => ({ message, details }))).toEqual([
      { message: WITHHELD_REJECTION_MESSAGE, details: undefined },
    ]);
    const { rejections } = await storage.loadQueue();
    expect(rejections.map(({ message, details }) => ({ message, details }))).toEqual([
      { message: WITHHELD_REJECTION_MESSAGE, details: undefined },
    ]);
  });

  it('keeps queued mutations of a revoked site and sends them: the server decides', async () => {
    const server = new AccessServer();
    server.sites = [NORTH, SOUTH];
    server.write('ticket', ticket(T2, SOUTH));
    const c = client(server);
    await c.sync();
    server.sites = [NORTH];
    await c.mutate('ticket.update', { id: T2, siteId: SOUTH, title: 'offline edit' });
    await c.sync();
    expect(server.pushes.flatMap((p) => p.mutations.map((m) => m.name))).toEqual(['ticket.update']);
    expect(c.rows('ticket')).toEqual([]);
  });

  it("continues under a new client id when the server says the id is another user's", async () => {
    const server = new AccessServer();
    server.foreign.add(CLIENT_ID);
    const c = client(server);
    await c.mutate('ticket.create', { id: T1, siteId: NORTH, title: 'mine', description: '' });
    await c.sync();
    expect(c.clientId).not.toBe(CLIENT_ID);
    expect(server.pushes.map((p) => [p.clientId === CLIENT_ID, p.mutations.map((m) => m.id)])).toEqual([
      [true, [1]],
      [false, [1]],
    ]);
    expect(c.syncError).toBeUndefined();
  });
});
