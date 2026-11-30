import { precondition } from '@fieldsync/test-kit';
import 'fake-indexeddb/auto';
import fc from 'fast-check';
import { openDB } from 'idb';
import {
  asVersion,
  IdbSyncStorage,
  LOCAL_SCHEMA_VERSION,
  LocalSchemaTooNew,
  localStorageLegacy,
  SyncClient,
  type PullResponse,
  type Change,
  type PushResponse,
  type SnapshotPage,
  type StorageClosedReason,
  type Transport,
  asClientId,
  asMutationId,
  queueLockName,
} from '../src';
import { CLIENT_ID } from './support/ids';
import { FakeLocks } from './support/locks';

const SITE = '33333333-3333-4333-8333-333333333333';
const LEGACY_ID = asClientId('6f1b1e5c-8a4e-4c1e-9d6f-0a2b3c4d5e6f');
const OTHER_ID = asClientId('22222222-2222-4222-8222-222222222222');
let dbCount = 0;
/** A database name of its own for each test. */
const fresh = () => `fieldsync-test-${(dbCount += 1)}`;
const ticket = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** A server that is never reachable. */
const offline: Transport = {
  push: () => Promise.reject(new Error('offline')),
  pull: () => Promise.reject(new Error('offline')),
  snapshot: () => Promise.reject(new Error('offline')),
};

/** `localStorage` as the original client left it. */
function legacyStore(entries: Record<string, string>) {
  const data = new Map(Object.entries(entries));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    removeItem: (k: string) => void data.delete(k),
  };
}

const opened: Array<{ close(): void }> = [];
async function open(name: string, options: Parameters<typeof IdbSyncStorage.open>[1] = {}) {
  const storage = await IdbSyncStorage.open(name, options);
  opened.push(storage);
  return storage;
}
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
});

describe('IdbSyncStorage', () => {
  it('starts empty, without a client id or a cursor', async () => {
    const storage = await open(fresh());
    await expect(storage.load()).resolves.toEqual({
      meta: {
        clientId: null,
        cursor: null,
        lastMutationId: 0,
        nextMutationId: 1,
        updateRequired: null,
        retiring: null,
        sites: null,
        profile: null,
      },
      base: new Map(),
      pending: [],
      rejections: [],
    });
  });

  it('keeps the queue, the rejections, the rows and the cursor across a reopen (a reload)', async () => {
    const name = fresh();
    const first = await open(name);
    await first.ensureClientId(CLIENT_ID);
    const queued = await first.enqueue({ name: 'ticket.create', args: { id: ticket(1) }, queuedAt: 't0' });
    await first.commit({
      meta: { cursor: asVersion(9), sites: [SITE], lastMutationId: 0 },
      base: { put: [['ticket/x', { id: 'x' }]] },
      rejections: { add: [{ mutation: queued.mutation, code: 'NOT_FOUND', message: 'gone' }] },
    });
    first.close();

    const second = await open(name);
    const state = await second.load();
    expect(state.meta).toMatchObject({ clientId: CLIENT_ID, cursor: 9, sites: [SITE], nextMutationId: 2 });
    expect(state.base).toEqual(new Map([['ticket/x', { id: 'x' }]]));
    expect(state.pending).toEqual([queued]);
    expect(state.rejections).toEqual([
      { seq: expect.any(Number) as number, mutation: queued.mutation, code: 'NOT_FOUND', message: 'gone' },
    ]);
  });

  it('keeps the first client id it is given', async () => {
    const storage = await open(fresh());
    await expect(storage.ensureClientId(CLIENT_ID)).resolves.toBe(CLIENT_ID);
    await expect(storage.ensureClientId(OTHER_ID)).resolves.toBe(CLIENT_ID);
  });

  it('gives every mutation its own id, also from two connections at once (two tabs)', async () => {
    const name = fresh();
    const [a, b] = [await open(name), await open(name)];
    const queued = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        (i % 2 ? a : b).enqueue({ name: 'ticket.create', args: { id: ticket(i) }, queuedAt: 't' }),
      ),
    );
    const ids = queued.map((q) => q.mutation.id).sort((x, y) => x - y);
    expect(ids).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect((await a.load()).meta.nextMutationId).toBe(21);
  });

  it('queues nothing, in any tab, while another holds the queue lock exclusive (signing out)', async () => {
    const name = fresh();
    const locks = new FakeLocks();
    const [a, b] = [await open(name, { locks }), await open(name, { locks })];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let counted: number | undefined;
    const signingOut = locks.request(queueLockName(name), async () => {
      await held;
      counted = (await a.loadQueue()).pending.length;
    });
    let queued = false;
    const change = b.enqueue({ name: 'ticket.create', args: { id: ticket(1) }, queuedAt: 't' }).then((q) => {
      queued = true;
      return q;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(queued).toBe(false);
    expect((await a.loadQueue()).pending).toEqual([]);

    release();
    await signingOut;
    expect(counted).toBe(0);
    await expect(change).resolves.toMatchObject({ mutation: { id: 1 } });
    expect((await a.loadQueue()).pending).toHaveLength(1);
  });

  it('queues changes of several tabs at once while nobody holds the lock exclusive', async () => {
    const name = fresh();
    const locks = new FakeLocks();
    const [a, b] = [await open(name, { locks }), await open(name, { locks })];
    const queued = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        (i % 2 ? a : b).enqueue({ name: 'ticket.create', args: { id: ticket(i) }, queuedAt: 't' }),
      ),
    );
    expect(queued.map((q) => q.mutation.id).sort()).toEqual([1, 2, 3, 4]);
  });

  it('writes a change all or nothing', async () => {
    const storage = await open(fresh());
    await storage.commit({ base: { put: [['ticket/a', { id: 'a' }]] } });
    // The second row cannot be cloned, so the whole transaction aborts, the first row with it.
    await expect(
      storage.commit({
        meta: { cursor: asVersion(5) },
        base: {
          put: [
            ['ticket/b', { id: 'b' }],
            ['ticket/c', { f: () => 1 }],
          ],
        },
      }),
    ).rejects.toThrow();
    const state = await storage.load();
    expect([...state.base.keys()]).toEqual(['ticket/a']);
    expect(state.meta.cursor).toBeNull();
  });

  it('raises the next mutation id, never lowers it', async () => {
    const storage = await open(fresh());
    await storage.commit({ meta: { nextMutationIdAtLeast: asMutationId(8) } });
    await storage.commit({ meta: { nextMutationIdAtLeast: asMutationId(3) } });
    expect((await storage.load()).meta.nextMutationId).toBe(8);
  });

  it('replaces the rows of a snapshot and removes queue entries in one write', async () => {
    const storage = await open(fresh());
    const q = await storage.enqueue({ name: 'ticket.create', args: {}, queuedAt: 't' });
    await storage.commit({ base: { put: [['ticket/old', { id: 'old' }]] } });
    await storage.commit({
      base: { replace: true, put: [['ticket/new', { id: 'new' }]] },
      pending: { delete: [q.seq] },
    });
    const state = await storage.load();
    expect([...state.base.keys()]).toEqual(['ticket/new']);
    expect(state.pending).toEqual([]);
  });

  it('restarts under a new client id: handled mutations wait for a pull, the rest is renumbered', async () => {
    const storage = await open(fresh());
    await storage.ensureClientId(CLIENT_ID);
    for (let i = 0; i < 4; i += 1) await storage.enqueue({ name: 'ticket.create', args: { n: i }, queuedAt: 't' });
    await storage.restartClient(OTHER_ID, asMutationId(2));
    const { meta, pending } = await storage.load();
    expect(meta).toMatchObject({ clientId: OTHER_ID, lastMutationId: 0, nextMutationId: 3, retiring: null });
    expect(pending.map((q) => [q.mutation.id, q.awaitingPull ?? false])).toEqual([
      [1, true],
      [2, true],
      [1, false],
      [2, false],
    ]);
  });

  it('reads a stored cursor that is not a version as no state, so the client loads a snapshot', async () => {
    const name = fresh();
    (await open(name)).close();
    const raw = await openDB(name, LOCAL_SCHEMA_VERSION);
    const meta = (await raw.get('meta', 'state')) as Record<string, unknown>;
    await raw.put('meta', { ...meta, cursor: -3, lastMutationId: 7, nextMutationId: 8 }, 'state');
    raw.close();

    const { meta: loaded } = await (await open(name)).load();
    expect(loaded).toMatchObject({ cursor: null, lastMutationId: 7, nextMutationId: 8 });
  });

  it.each([
    ['a client id that is not a lower-case UUID', { clientId: 'C1' }],
    ['a client id being retired that is not one', { retiring: 'old-id' }],
    ['a negative last mutation id', { lastMutationId: -1 }],
    ['a next mutation id of 0', { nextMutationId: 0 }],
  ])('refuses a stored state with %s instead of syncing under it', async (_case, damage) => {
    const name = fresh();
    (await open(name)).close();
    const raw = await openDB(name, LOCAL_SCHEMA_VERSION);
    await raw.put('meta', { ...((await raw.get('meta', 'state')) as object), ...damage }, 'state');
    raw.close();

    await expect((await open(name)).load()).rejects.toThrow('The stored client state is damaged');
  });

  describe('the original client in localStorage', () => {
    // Its keys were shared by every user of the browser: neither its id nor its rows can be told to
    // belong to the user signing in, and it kept no queue. Nothing is taken; the keys are removed.
    it('takes nothing of it, neither its client id nor its rows, and removes it', async () => {
      const legacy = legacyStore({
        fs_client_id: LEGACY_ID,
        fs_state: JSON.stringify({ cursor: 12, lastMutationId: 7, base: { 'ticket/x': { id: 'x' } } }),
        fs_token: 'kept',
      });
      const storage = await open(fresh(), { legacy: localStorageLegacy(legacy) });
      const state = await storage.load();
      expect(state.meta).toMatchObject({
        clientId: null,
        cursor: null,
        sites: null,
        lastMutationId: 0,
        nextMutationId: 1,
      });
      expect(state.base).toEqual(new Map());
      // The token is not the storage's business.
      expect([...legacy.data.keys()]).toEqual(['fs_token']);
    });

    it('removes entries that are damaged as well', async () => {
      const legacy = legacyStore({ fs_client_id: 'c1', fs_state: '{not json' });
      await open(fresh(), { legacy: localStorageLegacy(legacy) });
      expect([...legacy.data.keys()]).toEqual([]);
    });

    it('starts empty when there was no original client', async () => {
      const storage = await open(fresh(), { legacy: localStorageLegacy(legacyStore({})) });
      expect((await storage.load()).meta).toMatchObject({ clientId: null, lastMutationId: 0 });
    });
  });

  describe('local schema 2 (sites the rows cover)', () => {
    it('makes a state stored by schema 1 reload from a snapshot, keeping its queue', async () => {
      const name = fresh();
      const v1 = await open(name, { version: 1 });
      await v1.ensureClientId(CLIENT_ID);
      const queued = await v1.enqueue({ name: 'ticket.create', args: { id: ticket(1) }, queuedAt: 't0' });
      // Schema 1 kept no sites; its rows may be of sites the user never could access (F-07).
      await v1.commit({
        meta: { cursor: asVersion(9), lastMutationId: 0 },
        base: { put: [['ticket/x', { id: 'x' }]] },
      });
      v1.close();

      const v2 = await open(name);
      const state = await v2.load();
      expect(state.meta).toMatchObject({ clientId: CLIENT_ID, cursor: null, sites: null, nextMutationId: 2 });
      expect(state.pending).toEqual([queued]);
    });

    it('reads stored sites that are not a list of ids as no state', async () => {
      const name = fresh();
      const storage = await open(name);
      await storage.commit({ meta: { cursor: asVersion(4), sites: [SITE] } });
      storage.close();
      const raw = await openDB(name, LOCAL_SCHEMA_VERSION);
      await raw.put('meta', { ...((await raw.get('meta', 'state')) as object), sites: 'all' }, 'state');
      raw.close();
      expect((await (await open(name)).load()).meta).toMatchObject({ cursor: null, sites: null });
    });
  });

  describe('other tabs', () => {
    it('closes when another tab deletes the database (signing out), so the deletion is not blocked', async () => {
      const name = fresh();
      const closed: StorageClosedReason[] = [];
      await open(name, { onClosed: (reason) => closed.push(reason) });
      let blocked = false;
      await IdbSyncStorage.delete(name, { onBlocked: () => (blocked = true) });
      expect(closed).toEqual(['deleted']);
      expect(blocked).toBe(false);
      const after = await open(name);
      expect((await after.load()).meta.clientId).toBeNull();
    });

    it('closes for a tab that opens a newer local schema, which then goes on', async () => {
      const name = fresh();
      const closed: StorageClosedReason[] = [];
      await open(name, { onClosed: (reason) => closed.push(reason) });
      // A newer app: its schema is one version up (raw IndexedDB, since this code knows no step beyond its own schema).
      const newer = await openDB(name, LOCAL_SCHEMA_VERSION + 1);
      expect(closed).toEqual(['superseded']);
      newer.close();
    });

    it('refuses to open a newer local schema as a schema too new, and leaves its queue as it is', async () => {
      const name = fresh();
      const first = await open(name);
      await first.enqueue({ name: 'ticket.create', args: { id: ticket(1) }, queuedAt: 't0' });
      first.close();
      // A newer app upgraded the database (raw IndexedDB: this code knows no step beyond its own schema).
      (await openDB(name, LOCAL_SCHEMA_VERSION + 1)).close();

      const refused = await IdbSyncStorage.open(name).then(
        () => null,
        (err: unknown) => err,
      );
      expect(refused).toBeInstanceOf(LocalSchemaTooNew);
      expect(refused).toMatchObject({ found: LOCAL_SCHEMA_VERSION + 1, supported: LOCAL_SCHEMA_VERSION });
      const stored = await openDB(name);
      try {
        expect(stored.version).toBe(LOCAL_SCHEMA_VERSION + 1);
        expect(await stored.count('pending' as never)).toBe(1);
      } finally {
        stored.close();
      }
    });

    it('creates no database when a newer one is deleted while its version is looked up', async () => {
      const name = fresh();
      (await openDB(name, LOCAL_SCHEMA_VERSION + 1)).close();
      // Another tab signs out right when this open is refused: the deletion is queued before
      // anything this open does next.
      // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its factory below
      const original = IDBFactory.prototype.open;
      const spy = jest.spyOn(IDBFactory.prototype, 'open').mockImplementation(function (
        this: IDBFactory,
        n: string,
        version?: number,
      ) {
        const request = original.call(this, n, version);
        if (n === name && version !== undefined) {
          request.addEventListener('error', () => void indexedDB.deleteDatabase(name));
        }
        return request;
      });
      try {
        await expect(IdbSyncStorage.open(name)).rejects.toThrow();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect((await indexedDB.databases()).map((d) => d.name)).not.toContain(name);
      } finally {
        spy.mockRestore();
      }
    });

    it('waits for an older connection that does not close, and reports that it is blocked', async () => {
      const name = fresh();
      // A connection without a versionchange handler, as an app that ignores it would hold.
      const stubborn = await openDB(name, LOCAL_SCHEMA_VERSION, {
        upgrade(db) {
          db.createObjectStore('meta');
        },
      });
      let blocked = false;
      const newer = openDB(name, LOCAL_SCHEMA_VERSION + 1, { blocked: () => (blocked = true) });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(blocked).toBe(true);
      stubborn.close();
      (await newer).close();
    });

    it('tells every open waiting behind a blocked upgrade that it is blocked, once, and goes on once it is not', async () => {
      const name = fresh();
      (await open(name, { version: 1 })).close();
      // An older app's connection without a versionchange handler.
      const stubborn = await openDB(name, 1);
      const told = { first: 0, second: 0 };
      let waiting: Array<Promise<IdbSyncStorage>> = [];
      try {
        waiting = [IdbSyncStorage.open(name, { version: 2, onBlocked: () => (told.first += 1) })];
        await new Promise((resolve) => setTimeout(resolve, 20));
        precondition(told.first === 1, `the first open was told ${told.first} times that it is blocked`);
        // Queued behind the first open: the browser sends it no event of its own.
        waiting.push(IdbSyncStorage.open(name, { version: 2, onBlocked: () => (told.second += 1) }));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(told).toEqual({ first: 1, second: 1 });
      } finally {
        // Also on a failure, so that the waiting opens end.
        stubborn.close();
        (await Promise.all(waiting)).forEach((storage) => storage.close());
      }
      expect(told).toEqual({ first: 1, second: 1 });
    });
    it('does not tell an older app waiting behind a blocked upgrade to close the older tab: it is the older one', async () => {
      const name = fresh();
      (await open(name, { version: 1 })).close();
      const stubborn = await openDB(name, 1);
      let olderTold = 0;
      let newer: Promise<IdbSyncStorage> | undefined;
      let older: Promise<unknown> | undefined;
      try {
        newer = IdbSyncStorage.open(name, { version: 2 });
        await new Promise((resolve) => setTimeout(resolve, 20));
        older = IdbSyncStorage.open(name, { version: 1, onBlocked: () => (olderTold += 1) }).then(
          (storage) => storage,
          (err: unknown) => err,
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(olderTold).toBe(0);
      } finally {
        stubborn.close();
        (await newer)?.close();
      }
      // Once the upgrade is through, the older app learns that it is out of date.
      expect(await older).toBeInstanceOf(LocalSchemaTooNew);
      expect(olderTold).toBe(0);
    });
  });

  describe('a pull page with several changes of one row', () => {
    /** A server whose log holds `page` after an empty start: the second sync pulls it in one page. */
    function serverWith(page: () => Change[]): Transport {
      let pulls = 0;
      return {
        push: () => Promise.reject(new Error('nothing is queued')),
        pull: (from): Promise<PullResponse> => {
          pulls += 1;
          const changes = pulls === 1 ? [] : page();
          const head = asVersion(changes.at(-1)?.version ?? from);
          return Promise.resolve({ changes, nextCursor: head, hasMore: false, lastMutationId: 0, head, sites: [SITE] });
        },
        snapshot: (): Promise<SnapshotPage> =>
          Promise.resolve({ watermark: asVersion(0), head: asVersion(0), sites: [SITE], rows: [], next: null }),
      };
    }
    const change = (version: number, id: string, data: Record<string, unknown> | null): Change => ({
      version: asVersion(version),
      entity: 'ticket',
      id,
      siteId: SITE,
      op: data ? 'put' : 'del',
      data,
    });

    /** Syncs twice (a snapshot, then the page), then reads the rows as a reload finds them. */
    async function rowsAfterReload(page: () => Change[]): Promise<ReadonlyMap<string, unknown>> {
      const name = fresh();
      const client = new SyncClient({ clientId: CLIENT_ID, transport: serverWith(page), storage: await open(name) });
      try {
        await client.sync();
        await client.sync();
      } finally {
        client.dispose();
      }
      const reloaded = new SyncClient({ clientId: CLIENT_ID, transport: offline, storage: await open(name) });
      try {
        await reloaded.ready;
        return reloaded.view();
      } finally {
        reloaded.dispose();
      }
    }

    it('keeps a row deleted after the change that created it, and the last edit of an edited one', async () => {
      const rows = await rowsAfterReload(() => [
        change(1, 'a', { id: 'a', title: 'created' }),
        change(2, 'b', { id: 'b', title: 'first' }),
        change(3, 'a', { id: 'a', title: 'edited' }),
        change(4, 'a', null),
        change(5, 'b', { id: 'b', title: 'second' }),
      ]);
      expect(rows).toEqual(new Map([['ticket/b', { id: 'b', title: 'second' }]]));
    });

    it('stores what the log says in its order, for any changes of a few rows', async () => {
      const ids = ['a', 'b', 'c'];
      const step = fc.record({ id: fc.constantFrom(...ids), put: fc.boolean(), title: fc.string({ maxLength: 3 }) });
      await fc.assert(
        fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 12 }), async (steps) => {
          const page = steps.map((s, i) => change(i + 1, s.id, s.put ? { id: s.id, title: s.title } : null));
          const expected = new Map<string, unknown>();
          for (const c of page) {
            if (c.data) expected.set(`ticket/${c.id}`, c.data);
            else expected.delete(`ticket/${c.id}`);
          }
          expect(await rowsAfterReload(() => page)).toEqual(expected);
        }),
        { numRuns: 50 },
      );
    });
  });

  it('serves a client across a reload: the queue is sent after the reload', async () => {
    const name = fresh();
    const before = new SyncClient({ clientId: CLIENT_ID, transport: offline, storage: await open(name) });
    await before.mutate('ticket.create', { id: ticket(1), siteId: SITE, title: 'Offline', description: '' });
    before.dispose();

    const pushed: number[] = [];
    const online: Transport = {
      push: (req): Promise<PushResponse> => {
        pushed.push(...req.mutations.map((m) => m.id));
        return Promise.resolve({
          results: req.mutations.map((m) => ({ id: m.id, status: 'applied' as const })),
          lastMutationId: asMutationId(1),
        });
      },
      pull: (): Promise<PullResponse> =>
        Promise.resolve({
          changes: [],
          nextCursor: asVersion(0),
          hasMore: false,
          lastMutationId: asMutationId(1),
          head: asVersion(0),
          sites: [SITE],
        }),
      snapshot: (): Promise<SnapshotPage> =>
        Promise.resolve({ watermark: asVersion(0), head: asVersion(0), sites: [SITE], rows: [], next: null }),
    };
    const after = new SyncClient({ clientId: CLIENT_ID, transport: online, storage: await open(name) });
    try {
      await after.ready;
      expect(after.rows('ticket').map((t) => t.title)).toEqual(['Offline']);
      await after.sync();
      expect(pushed).toEqual([1]);
      expect(after.pendingCount).toBe(0);
    } finally {
      after.dispose();
    }
  });
});
