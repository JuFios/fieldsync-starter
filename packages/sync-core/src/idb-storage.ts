import { RejectionAlreadyResolved } from './errors';
import { isProfile } from './transport';
import { deleteDB, openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction, type StoreNames } from 'idb';
import {
  changedMeta,
  stateChangeError,
  MUTATION_FORMAT_VERSION,
  restartedQueue,
  type NewMutation,
  type StateChange,
  type StoredMutation,
  type StoredRejection,
  type StoredState,
  type SyncMeta,
  type SyncStorage,
} from './storage';
import {
  asMutationId,
  asVersion,
  isClientId,
  isLastMutationId,
  isMutationId,
  type ClientId,
  type LastMutationId,
  type Row,
  type Version,
} from './types';

/** The version of the client's local schema (IndexedDB version); each step below upgrades by one. */
export const LOCAL_SCHEMA_VERSION = 2;

const META_KEY = 'state';

/** The local schema, version 1. */
interface SyncDb extends DBSchema {
  /** One record (`META_KEY`): the client's own state. */
  meta: { key: string; value: SyncMeta & { legacyImported?: boolean } };
  /** The server's rows by `entity/id`. */
  base: { key: string; value: Row };
  /** The queue, by queue position (`seq`, generated). */
  pending: { key: number; value: StoredMutation };
  /** Rejected mutations kept for the user, by position (`seq`, generated). */
  rejections: { key: number; value: StoredRejection };
}

type Stores = StoreNames<SyncDb>;
type UpgradeTx = IDBPTransaction<SyncDb, Stores[], 'versionchange'>;
type WriteTx = IDBPTransaction<SyncDb, ['meta', 'base', 'pending', 'rejections'], 'readwrite'>;

/**
 * Where the original client kept its state (`fs_state`, `fs_client_id` in `localStorage`; never its
 * queue), and how it is removed once the database replacing it exists.
 */
export interface LegacySource {
  /** Whether any of the original entries is there. */
  exists(): boolean;
  remove(): void;
}

const LEGACY_STATE_KEY = 'fs_state';
const LEGACY_CLIENT_ID_KEY = 'fs_client_id';

/**
 * The original client's `localStorage` entries, read defensively (they come from an older app and
 * may be damaged). Nothing of them is imported, they are only removed once the new database exists:
 * the keys were shared by every user of the browser, so neither the rows nor the client id can be
 * told to belong to the user signing in. An id of another user would be refused by the server
 * (403 CLIENT_FORBIDDEN), and rows of another user's sites must not be shown. The original client
 * kept no queue, so nothing is lost: the client starts under a new id and loads a snapshot.
 */
export function localStorageLegacy(storage: Pick<Storage, 'getItem' | 'removeItem'>): LegacySource {
  return {
    exists: () => storage.getItem(LEGACY_STATE_KEY) !== null || storage.getItem(LEGACY_CLIENT_ID_KEY) !== null,
    remove() {
      storage.removeItem(LEGACY_STATE_KEY);
      storage.removeItem(LEGACY_CLIENT_ID_KEY);
    },
  };
}

/** One step of the local schema: from version `i` to `i + 1` (index `i`), inside the upgrade transaction. */
type UpgradeStep = (db: IDBPDatabase<SyncDb>, tx: UpgradeTx, legacy: boolean) => void;

const STEPS = [
  // 0 → 1: the stores; the original client's entries are marked for removal (nothing is taken).
  (db, tx, legacy) => {
    db.createObjectStore('meta');
    db.createObjectStore('base');
    db.createObjectStore('pending', { keyPath: 'seq', autoIncrement: true });
    db.createObjectStore('rejections', { keyPath: 'seq', autoIncrement: true });
    const meta: SyncMeta & { legacyImported?: boolean } = {
      clientId: null,
      cursor: null,
      lastMutationId: 0,
      nextMutationId: asMutationId(1),
      updateRequired: null,
      retiring: null,
      sites: null,
      profile: null,
      ...(legacy ? { legacyImported: true } : {}),
    };
    void tx.objectStore('meta').put(meta, META_KEY);
  },
  // 1 → 2: the sites the rows cover (partial replication). A state stored before them may hold rows
  // of sites the user never could access (incremental pulls were not filtered, F-07), and which
  // sites it covers is unknown: the client reloads a snapshot. The queue is kept.
  (_db, tx) => {
    const store = tx.objectStore('meta');
    void store.get(META_KEY).then((meta) => {
      if (meta) void store.put({ ...meta, cursor: null, sites: null }, META_KEY);
    });
  },
] as const satisfies readonly UpgradeStep[];

/**
 * The database holds a newer local schema than this code knows: a newer app upgraded it, and this one
 * is out of date (a page loaded before the update, or a cached copy). Nothing in it was changed;
 * loading the current app opens it.
 */
export class LocalSchemaTooNew extends Error {
  constructor(
    /** The version of the stored schema. */
    readonly found: number,
    /** The newest version this code can open. */
    readonly supported: number,
  ) {
    super(`The local database has schema ${found}; this app knows up to ${supported}`);
    this.name = 'LocalSchemaTooNew';
  }
}

/** Whether opening failed because the stored version is higher than the one asked for. */
function isVersionError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'VersionError';
}

/** Why an open storage stopped working. */
export type StorageClosedReason =
  /** Another tab opened a newer local schema (a newer app); this one closed so that tab can go on. */
  | 'superseded'
  /** The database is being deleted (the user signed out in another tab). */
  | 'deleted'
  /** The browser closed the database (storage cleared, a disk error). */
  | 'terminated';

export interface IdbOpenOptions {
  /** Entries of the original client, removed once the first upgrade committed (checked before it). */
  legacy?: LegacySource;
  /**
   * Another tab keeps an older version open, so the upgrade waits until that tab closes it. Called
   * at most once per open: for this open's own `blocked` event, or when another tab's open of the
   * same database reports one (see {@link upgradePeers}).
   */
  onBlocked?: () => void;
  /** The storage stopped working; the client using it must stop. */
  onClosed?: (reason: StorageClosedReason) => void;
  /** Local schema version to open (defaults to {@link LOCAL_SCHEMA_VERSION}); for upgrade tests. */
  version?: number;
  /**
   * The browser's Web Locks (`navigator.locks`). With them, every change is queued holding the
   * database's {@link queueLockName} lock shared: whoever holds it exclusive (signing out) knows that
   * no tab queues anything meanwhile. Without them nothing is locked.
   */
  locks?: QueueLocks | undefined;
}

/** What {@link IdbOpenOptions.locks} needs of a `LockManager`. */
export type QueueLocks = Pick<LockManager, 'request'>;

/**
 * The Web Lock of a database's queue: queueing a change holds it shared; holding it exclusive
 * (`navigator.locks.request(queueLockName(name), callback)`) keeps every tab from queueing anything
 * until the callback ends, for example while the unsynced changes are counted and the data deleted.
 */
export function queueLockName(databaseName: string): string {
  return `${databaseName}:queue`;
}

/**
 * Runs the requests of one write transaction and waits for it to complete. A request can fail
 * synchronously (a value IndexedDB cannot clone throws from `put` before any request exists); the
 * transaction would then still commit the requests made before it, so any failure aborts it
 * explicitly: the write is all or nothing.
 */
async function writeAll<T>(tx: { done: Promise<void>; abort(): void }, work: () => Promise<T>): Promise<T> {
  try {
    const [result] = await Promise.all([work(), tx.done]);
    return result;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Already finished or aborted: nothing of it was committed after the failure.
    }
    throw err;
  }
}

function isMeta(value: unknown): value is SyncMeta {
  if (value === null || typeof value !== 'object') return false;
  const m = value as Record<string, unknown>;
  const clientIdOrNull = (id: unknown) => id === null || isClientId(id);
  return (
    clientIdOrNull(m.clientId) &&
    clientIdOrNull(m.retiring) &&
    isLastMutationId(m.lastMutationId) &&
    isMutationId(m.nextMutationId)
  );
}

/** The cursor and the sites, which only go together: without either the client reloads a snapshot. */
function stateOf(meta: SyncMeta): Pick<SyncMeta, 'cursor' | 'sites'> {
  const cursor = cursorOf(meta.cursor);
  const sites = sitesOf(meta.sites);
  return cursor === null || sites === null ? { cursor: null, sites: null } : { cursor, sites };
}

/** Stored sites that are not a list of site ids (edited or damaged storage) are unknown: the client reloads. */
function sitesOf(value: unknown): readonly string[] | null {
  return Array.isArray(value) && value.every((s) => typeof s === 'string') ? value : null;
}

/** A stored cursor that is not a version (edited or damaged storage) cannot be pulled from: no state. */
function cursorOf(value: unknown): Version | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? asVersion(value) : null;
}

/**
 * What the opens of one database tell each other while they wait (see {@link upgradePeers}), with
 * the local schema version each asks for.
 */
type UpgradeMessage = { type: 'ask' | 'blocked'; version: number };

function isUpgradeMessage(data: unknown): data is UpgradeMessage {
  if (typeof data !== 'object' || data === null) return false;
  const { type, version } = data as { type?: unknown; version?: unknown };
  return (type === 'ask' || type === 'blocked') && typeof version === 'number';
}

/**
 * Lets the opens of one database that wait at the same time all say why. The browser sends
 * `blocked` only to the open first in line; an open of another tab waits behind it without any
 * event (W3C IndexedDB, "open a database connection": requests wait in a queue per database). So an
 * open that is blocked says so on a channel of the database, and answers an open that starts later
 * and asks. Only opens of that version or a newer one are told: an older app waiting behind the
 * upgrade is the outdated one, and learns so once it is through (`LocalSchemaTooNew`). Without
 * BroadcastChannel only the first open is told.
 */
function upgradePeers(name: string, version: number, onBlocked: () => void): { blocked(): void; close(): void } {
  if (typeof BroadcastChannel !== 'function') return { blocked: onBlocked, close: () => undefined };
  const channel = new BroadcastChannel(`${name}:upgrade`);
  let blockedHere = false;
  channel.onmessage = (event: MessageEvent<unknown>) => {
    if (!isUpgradeMessage(event.data)) return;
    const { type, version: theirs } = event.data;
    if (type === 'blocked') {
      if (theirs <= version) onBlocked();
    } else if (blockedHere && version <= theirs) {
      channel.postMessage({ type: 'blocked', version } satisfies UpgradeMessage);
    }
  };
  channel.postMessage({ type: 'ask', version } satisfies UpgradeMessage);
  return {
    blocked() {
      blockedHere = true;
      onBlocked();
      channel.postMessage({ type: 'blocked', version } satisfies UpgradeMessage);
    },
    close: () => channel.close(),
  };
}

/**
 * The client's state in IndexedDB (through `idb`): one database per user (its name is the user's
 * namespace), with the stores of {@link SyncDb}. Every operation is one transaction that awaits
 * nothing but its own requests (a transaction commits as soon as it has no pending request, so an
 * outside `await` would end it: MDN "Using IndexedDB", `idb` "Transaction lifetime"), and resolves
 * only once it completed (`tx.done`); a failed request aborts it, and the operation rejects (a full
 * quota is a `QuotaExceededError`).
 *
 * Another tab that opens a newer local schema makes this connection `blocking`: it closes at once,
 * so the newer app is not kept waiting, and reports `superseded`. The same happens when another tab
 * deletes the database (signing out).
 */
export class IdbSyncStorage implements SyncStorage {
  private constructor(
    private readonly db: IDBPDatabase<SyncDb>,
    private readonly queueLock: { locks: QueueLocks; name: string } | undefined,
  ) {}

  static async open(name: string, options: IdbOpenOptions = {}): Promise<IdbSyncStorage> {
    const target = options.version ?? LOCAL_SCHEMA_VERSION;
    if (target > STEPS.length) throw new RangeError(`no upgrade step to local schema ${target}`);
    // Read before opening: the upgrade transaction must not await anything but its own requests.
    const legacy = options.legacy?.exists() ?? false;
    let closedBy: StorageClosedReason | undefined;
    let told = false;
    const peers = upgradePeers(name, target, () => {
      if (told) return;
      told = true;
      options.onBlocked?.();
    });
    const db = await openDB<SyncDb>(name, target, {
      upgrade(database, oldVersion, newVersion, tx) {
        for (let v = oldVersion; v < (newVersion ?? target); v += 1) {
          const step: UpgradeStep | undefined = STEPS[v];
          step?.(database, tx, v === 0 && legacy);
        }
      },
      blocked: () => peers.blocked(),
      blocking: (_current, blockedVersion) => {
        closedBy = blockedVersion === null ? 'deleted' : 'superseded';
        db.close();
        options.onClosed?.(closedBy);
      },
      terminated: () => {
        if (closedBy === undefined) options.onClosed?.('terminated');
      },
    })
      .catch(async (err: unknown) => {
        if (!isVersionError(err)) throw err;
        // Listed, not opened: opening it without a version would create it anew had another tab
        // deleted it meanwhile (signing out). Gone or no newer by then, the refusal is reported as is.
        const found = (await globalThis.indexedDB.databases()).find((d) => d.name === name)?.version;
        if (found === undefined || found <= target) throw err;
        throw new LocalSchemaTooNew(found, target);
      })
      .finally(() => peers.close());
    const storage = new IdbSyncStorage(db, options.locks && { locks: options.locks, name: queueLockName(name) });
    await storage.finishLegacyImport(options.legacy);
    return storage;
  }

  /** Deletes a client's database (signing out); waits for other tabs to close it. */
  static delete(name: string, options: { onBlocked?: () => void } = {}): Promise<void> {
    return deleteDB(name, { blocked: () => options.onBlocked?.() });
  }

  /** Removes the original client's entries once their import is stored; idempotent across reloads. */
  private async finishLegacyImport(legacy: LegacySource | undefined): Promise<void> {
    const meta = await this.db.get('meta', META_KEY);
    if (!meta?.legacyImported) return;
    legacy?.remove();
    const tx = this.db.transaction('meta', 'readwrite');
    const current = await tx.store.get(META_KEY);
    if (current) {
      const { legacyImported: _done, ...rest } = current;
      await tx.store.put(rest, META_KEY);
    }
    await tx.done;
  }

  async load(): Promise<StoredState> {
    const tx = this.db.transaction(['meta', 'base', 'pending', 'rejections'], 'readonly');
    const [meta, keys, rows, pending, rejections] = await Promise.all([
      tx.objectStore('meta').get(META_KEY),
      tx.objectStore('base').getAllKeys(),
      tx.objectStore('base').getAll(),
      tx.objectStore('pending').getAll(),
      tx.objectStore('rejections').getAll(),
      tx.done,
    ]);
    if (!isMeta(meta)) throw new Error('The stored client state is damaged');
    const { legacyImported: _imported, ...clean } = meta;
    return {
      // Without a cursor the client reloads a snapshot, which replaces the rows as well. A profile
      // stored before profiles were kept, or damaged, is read again at the next sync.
      meta: { ...clean, ...stateOf(clean), profile: isProfile(clean.profile) ? clean.profile : null },
      base: new Map(keys.map((key, i) => [key, rows[i] as Row])),
      pending,
      rejections,
    };
  }

  async loadQueue(): Promise<Pick<StoredState, 'pending' | 'rejections'>> {
    const tx = this.db.transaction(['pending', 'rejections'], 'readonly');
    const [pending, rejections] = await Promise.all([
      tx.objectStore('pending').getAll(),
      tx.objectStore('rejections').getAll(),
      tx.done,
    ]);
    return { pending, rejections };
  }

  async ensureClientId(candidate: ClientId): Promise<ClientId> {
    const tx = this.db.transaction('meta', 'readwrite', { durability: 'strict' });
    return writeAll(tx, async () => {
      const meta = await tx.store.get(META_KEY);
      if (!meta) throw new Error('The stored client state is missing');
      const clientId = meta.clientId ?? candidate;
      if (meta.clientId === null) await tx.store.put({ ...meta, clientId }, META_KEY);
      return clientId;
    });
  }

  enqueue(entry: NewMutation): Promise<StoredMutation> {
    if (!this.queueLock) return this.write(entry);
    const { locks, name } = this.queueLock;
    // The lock is held until the write completes; `request` resolves with what the write resolves
    // with (its declared type keeps the callback's promise, which `then` unwraps).
    return locks.request(name, { mode: 'shared' }, () => this.write(entry)).then((queued) => queued);
  }

  private async write(entry: NewMutation): Promise<StoredMutation> {
    const tx = this.db.transaction(['meta', 'pending', 'rejections'], 'readwrite', { durability: 'strict' });
    return writeAll(tx, async () => {
      if (entry.resolves !== undefined) {
        // Checked in the write that removes it: of two tabs answering one rejection, one queues.
        const rejections = tx.objectStore('rejections');
        if ((await rejections.getKey(entry.resolves)) === undefined) throw new RejectionAlreadyResolved(entry.resolves);
        await rejections.delete(entry.resolves);
      }
      const meta = await tx.objectStore('meta').get(META_KEY);
      if (!meta) throw new Error('The stored client state is missing');
      const draft = {
        v: MUTATION_FORMAT_VERSION,
        mutation: { id: meta.nextMutationId, name: entry.name, args: entry.args },
        queuedAt: entry.queuedAt,
      };
      // The key path `seq` is generated: the record is stored without it.
      const seq = await tx.objectStore('pending').add(draft as StoredMutation);
      const nextMutationId = asMutationId(meta.nextMutationId + 1);
      await tx.objectStore('meta').put({ ...meta, nextMutationId }, META_KEY);
      return { ...draft, seq };
    });
  }

  async commit(change: StateChange): Promise<void> {
    const refused = stateChangeError(change);
    if (refused) throw refused;
    const tx = this.db.transaction(['meta', 'base', 'pending', 'rejections'], 'readwrite', {
      durability: change.durability ?? 'strict',
    });
    await writeAll(tx, async () => {
      const work: Array<Promise<unknown>> = [];
      try {
        this.queueChange(tx, change, work);
      } catch (err) {
        // The requests already made end with the abort that follows; their rejections are expected.
        for (const request of work) request.catch(() => undefined);
        throw err;
      }
      await Promise.all(work);
    });
  }

  /** Makes the requests of one state change in `tx`, adding each to `work`. */
  private queueChange(tx: WriteTx, change: StateChange, work: Array<Promise<unknown>>): void {
    if (change.meta) {
      const metaStore = tx.objectStore('meta');
      work.push(
        metaStore.get(META_KEY).then((meta) => {
          if (!meta) throw new Error('The stored client state is missing');
          return metaStore.put(changedMeta(meta, change.meta), META_KEY);
        }),
      );
    }
    const base = tx.objectStore('base');
    if (change.base?.replace) work.push(base.clear());
    for (const key of change.base?.delete ?? []) work.push(base.delete(key));
    for (const [key, row] of change.base?.put ?? []) work.push(base.put(row, key));
    const pending = tx.objectStore('pending');
    for (const seq of change.pending?.delete ?? []) work.push(pending.delete(seq));
    for (const q of change.pending?.put ?? []) work.push(pending.put(q));
    const rejections = tx.objectStore('rejections');
    if (change.rejections?.clear) work.push(rejections.clear());
    for (const seq of change.rejections?.delete ?? []) work.push(rejections.delete(seq));
    for (const r of change.rejections?.update ?? []) {
      work.push(rejections.getKey(r.seq).then((stored) => (stored === undefined ? undefined : rejections.put(r))));
    }
    for (const r of change.rejections?.add ?? []) work.push(rejections.add(r as StoredRejection));
  }

  async restartClient(clientId: ClientId, lastHandled: LastMutationId): Promise<void> {
    const tx = this.db.transaction(['meta', 'pending'], 'readwrite', { durability: 'strict' });
    await writeAll(tx, async () => {
      const [meta, queue] = await Promise.all([
        tx.objectStore('meta').get(META_KEY),
        tx.objectStore('pending').getAll(),
      ]);
      if (!meta) throw new Error('The stored client state is missing');
      const restarted = restartedQueue(queue, lastHandled);
      const renumbered = restarted.filter((q) => q.appliedAt === undefined && !q.awaitingPull).length;
      const nextMutationId = asMutationId(renumbered + 1);
      await Promise.all([
        ...restarted.map((q) => tx.objectStore('pending').put(q)),
        tx.objectStore('meta').put({ ...meta, clientId, lastMutationId: 0, nextMutationId, retiring: null }, META_KEY),
      ]);
    });
  }

  close(): void {
    this.db.close();
  }
}
