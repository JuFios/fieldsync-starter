import { backoffDelay, DEFAULT_BACKOFF, type BackoffPolicy } from './backoff';
import { systemClock, type SyncClock, type TimerHandle } from './clock';
import { MUTATORS, MutationRejected, partsInState, type MutatorTx } from './mutators';
import { soloTab, type TabCoordinator, type TabMessage } from './tabs';
import {
  MUTATION_FORMAT_VERSION,
  type StateChange,
  type StoredMutation,
  type StoredRejection,
  type SyncStorage,
  type UpdateRequired,
} from './storage';
import { RESET_REQUIRED, TransportError, type RequestOptions, type Transport } from './transport';
import {
  asClientId,
  asLastMutationId,
  asMutationId,
  asVersion,
  MAX_PUSH_BODY_BYTES,
  MAX_PUSH_MUTATIONS,
  MAX_SNAPSHOT_SITES,
  PROTOCOL_VERSION,
  type ClientId,
  type EntityName,
  type LastMutationId,
  type Mutation,
  type MutatorName,
  type Profile,
  type PullResponse,
  type PushResponse,
  type Rejection,
  type Row,
  type Version,
  WITHHELD_REJECTION_MESSAGE,
} from './types';

/**
 * `error`: the client's storage refused a write, so what it shows may not survive a reload; it keeps
 * retrying. `loading`: the client is reading a snapshot of the server's state (it has none yet, or its cursor
 * fell behind the collected part of the change log); its view still shows the previous state.
 */
export type SyncStatus = 'idle' | 'syncing' | 'loading' | 'offline' | 'error' | 'update-required' | 'unauthorized';

/**
 * What the status line shows (task 3.3.3): `synced` (nothing waits for the server), `pending` (local
 * changes are not applied yet), `offline` (the server cannot be reached), `rejected` (the server
 * refused changes; they are listed until dismissed), plus `loading` (reading a snapshot), `error` (the
 * local storage refuses writes), `update-required` (the server no longer speaks this app's
 * protocol: the app has to be updated; the queue is kept for the updated app) and `unauthorized`
 * (the server does not accept the user's token: nothing syncs until the user signs in again; the
 * queue is kept, and signing out says how much of it is lost).
 */
export type SyncIndicator =
  'synced' | 'pending' | 'offline' | 'rejected' | 'loading' | 'error' | 'update-required' | 'unauthorized';

/** Changes and snapshot rows per request. */
const PAGE_SIZE = 500;

/**
 * Snapshots started in one sync before giving up until the next retry. A snapshot is answered
 * RESET_REQUIRED again only if it took longer than the server's change-log retention.
 */
const MAX_SNAPSHOT_ATTEMPTS = 3;

/** The client's storage refused a write (full, or unavailable); `cause` is the storage's error. */
export class StorageFailure extends Error {
  constructor(cause: unknown) {
    super(`The client's storage refused a write: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
    this.name = 'StorageFailure';
  }
}

/** A request that got no answer within the client's request timeout. */
export class RequestTimeout extends Error {
  constructor(readonly ms: number) {
    super(`No answer within ${ms} ms`);
    this.name = 'RequestTimeout';
  }
}

/** How long a request may take before the client gives up on it and retries later. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** What a step of a disposed client rejects with: it stops without storing or reporting anything. */
export class ClientDisposed extends Error {
  constructor() {
    super('The sync client was disposed');
    this.name = 'ClientDisposed';
  }
}

/** What the client reports for a failed sync. */
function syncErrorOf(err: unknown): SyncError {
  if (err instanceof TransportError) {
    return { status: err.status, code: err.code, ...(err.details ? { details: err.details } : {}) };
  }
  if (err instanceof StorageFailure) return { status: 0, code: 'STORAGE' };
  return { status: 0, code: err instanceof RequestTimeout ? 'TIMEOUT' : 'NETWORK' };
}

const STATUSES: readonly SyncStatus[] = [
  'idle',
  'syncing',
  'loading',
  'offline',
  'error',
  'update-required',
  'unauthorized',
];

function isSyncStatus(value: string): value is SyncStatus {
  return (STATUSES as readonly string[]).includes(value);
}

/**
 * The server does not accept the user's credentials: 401 (an unknown, replaced or revoked token), or
 * a 403 other than for a client id of another user (which the client handles by taking a new id).
 * Retrying cannot help, so the client stops instead of showing "offline" and trying for ever.
 */
function isUnauthorized(err: unknown): boolean {
  return (
    err instanceof TransportError && (err.status === 401 || (err.status === 403 && err.code !== 'CLIENT_FORBIDDEN'))
  );
}

/** The server will not apply this client id's next mutation: a gap in its ids, or a retired id. */
function isClientGone(err: unknown): boolean {
  return err instanceof TransportError && (err.code === 'MUTATION_OUT_OF_ORDER' || err.code === 'CLIENT_RETIRED');
}

/** Whether a stored refusal holds for this app; one of an older protocol is history: the app was updated. */
function refusesThisApp(refused: UpdateRequired | null): refused is UpdateRequired {
  return refused !== null && refused.version >= PROTOCOL_VERSION;
}

/** What a queue written by a newer app asks for: it holds formats this code cannot send. */
function requiredByQueue(pending: readonly StoredMutation[]): UpdateRequired | null {
  if (!pending.some((q) => q.v > MUTATION_FORMAT_VERSION)) return null;
  return { version: PROTOCOL_VERSION, min: PROTOCOL_VERSION + 1, max: PROTOCOL_VERSION + 1 };
}

function isResetRequired(err: unknown): boolean {
  return err instanceof TransportError && err.code === RESET_REQUIRED;
}

/** Another user owns this client id (403): the server applies and tells nothing under it for this user. */
function isClientForbidden(err: unknown): boolean {
  return err instanceof TransportError && err.code === 'CLIENT_FORBIDDEN';
}

/** The site of a stored row (every ticket and part names its own). */
function siteOfRow(row: Row): string | undefined {
  return typeof row.siteId === 'string' ? row.siteId : undefined;
}

/** What a page does to the rows it touches: the row each key ends as, or null when it is deleted. */
type RowEffect = Map<string, Row | null>;

/**
 * What a pull page leaves of the client's rows (partial replication, task 3.3.4). First every row of
 * a site the page no longer lists (its access was revoked, or it is a row of a site the client
 * should never have had), then the page's changes in the log's order, for the sites whose rows the
 * client holds (`loaded`): a site granted but not loaded yet comes with a snapshot of its own (see
 * `SyncClient.loadSites`). One map, so that a row the purge removes and the page writes again (a
 * ticket moved to another site of the user) ends as the page says; the storages refuse a change that
 * puts and deletes one row, and a map cannot have both.
 */
function pageEffect(
  base: ReadonlyMap<string, Row>,
  page: Pick<PullResponse, 'changes' | 'sites'>,
  loaded: ReadonlySet<string>,
): RowEffect {
  const live = new Set(page.sites);
  const effect: RowEffect = new Map();
  for (const [key, row] of base) {
    const site = siteOfRow(row);
    if (site === undefined || !live.has(site)) effect.set(key, null);
  }
  for (const change of page.changes) {
    if (!loaded.has(change.siteId) || !live.has(change.siteId)) continue;
    effect.set(`${change.entity}/${change.id}`, change.op === 'put' && change.data ? change.data : null);
  }
  return effect;
}

/** An effect as the storage takes it: rows to put and keys to delete, never one key in both. */
function stored(effect: RowEffect): { put: Array<[string, Row]>; delete: string[] } {
  const put: Array<[string, Row]> = [];
  const removed: string[] = [];
  for (const [key, row] of effect) {
    if (row) put.push([key, row]);
    else removed.push(key);
  }
  return { put, delete: removed };
}

function applyEffect(state: Map<string, Row>, effect: RowEffect): void {
  for (const [key, row] of effect) {
    if (row) state.set(key, row);
    else state.delete(key);
  }
}

/** Applies a page's changes of the given sites to rows being loaded, in the log's order. */
function applySiteChanges(state: Map<string, Row>, changes: PullResponse['changes'], sites: ReadonlySet<string>): void {
  for (const change of changes) {
    if (!sites.has(change.siteId)) continue;
    const key = `${change.entity}/${change.id}`;
    if (change.op === 'put' && change.data) state.set(key, change.data);
    else state.delete(key);
  }
}

/** Removes the rows whose site is not in `sites`. */
function keepSites(state: Map<string, Row>, sites: ReadonlySet<string>): void {
  for (const [key, row] of state) {
    const site = siteOfRow(row);
    if (site === undefined || !sites.has(site)) state.delete(key);
  }
}

const ENTITIES: readonly EntityName[] = ['ticket', 'part'];

/**
 * Whether a rejection concerns one of the `lost` sites: an argument names one, or names a row of
 * `base` in one (a part's adjustment names the part only, a moved ticket's arguments an old site).
 */
function concernsSites(
  r: Pick<RejectedMutation, 'mutation'>,
  base: ReadonlyMap<string, Row>,
  lost: ReadonlySet<string>,
) {
  return Object.values(r.mutation.args).some((value) => {
    if (typeof value !== 'string') return false;
    if (lost.has(value)) return true;
    return ENTITIES.some((entity) => {
      const row = base.get(`${entity}/${value}`);
      const site = row === undefined ? undefined : siteOfRow(row);
      return site !== undefined && lost.has(site);
    });
  });
}

/** A rejection with the server's reason withheld: see {@link WITHHELD_REJECTION_MESSAGE}. */
function withheld<R extends RejectedMutation>({ details: _details, ...r }: R): Omit<R, 'details'> {
  return { ...r, message: WITHHELD_REJECTION_MESSAGE };
}

function isWithheld(r: RejectedMutation): boolean {
  return r.message === WITHHELD_REJECTION_MESSAGE && r.details === undefined;
}

function intersect(a: ReadonlySet<string>, b: readonly string[]): Set<string> {
  const keep = new Set(b);
  return new Set([...a].filter((s) => keep.has(s)));
}

function sorted(sites: Iterable<string>): string[] {
  return [...sites].sort();
}

/**
 * Why the last sync failed: the server's problem code, NETWORK when the request failed without an
 * answer, TIMEOUT when no answer came within the request timeout, STORAGE when the client's storage
 * refused to keep what the server said.
 */
export interface SyncError {
  /** 0 when no answer arrived. */
  status: number;
  code: string;
  details?: Readonly<Record<string, unknown>>;
}

/**
 * A mutation the server refused, with its reason; the client keeps it for the user to see and act on.
 * `seq` is its place among the kept rejections: unique and never reused (mutation ids start again
 * from 1 under a new client id), so it keys it in a list and names it to {@link SyncClient.dismissRejection}
 * and to `mutate`'s `resolves`.
 */
export interface RejectedMutation extends Rejection {
  seq: number;
  mutation: Mutation;
}

const utf8 = new TextEncoder();

/** UTF-8 bytes of a value's JSON; the same in Node and browsers. */
function jsonBytes(value: unknown): number {
  return utf8.encode(JSON.stringify(value)).length;
}

/** The longest mutation id, for the size of a mutation before the storage gives it its id. */
const LONGEST_ID = Number.MAX_SAFE_INTEGER;

/** How {@link SyncClient.mutate} queues a mutation. */
export interface MutateOptions {
  /**
   * The `seq` of a kept rejection the mutation answers (retrying it, or another step instead): the
   * rejection is removed in the same write that queues the mutation, so the answer is queued once.
   */
  resolves?: number;
}

export interface SyncClientOptions {
  /** The client id to take when the storage holds none yet (its first start); otherwise a new UUID. */
  clientId?: ClientId;
  transport: Transport;
  storage: SyncStorage;
  /** Time and timers; defaults to the system clock. */
  clock?: SyncClock;
  /**
   * Longest wait for one request, in milliseconds; see {@link DEFAULT_REQUEST_TIMEOUT_MS}. `Infinity`
   * waits as long as the transport does.
   */
  requestTimeoutMs?: number;
  /** Delays between retries; see {@link DEFAULT_BACKOFF}. */
  backoff?: BackoffPolicy;
  /** Random numbers in [0, 1) for the jitter of retries; defaults to `Math.random`. */
  random?: () => number;
  /** New client ids (the first one, and one after a 409); defaults to random UUIDs. */
  newClientId?: () => ClientId;
  /**
   * The other tabs of the user on the same storage (see {@link BrowserTabs}); by default the client
   * is alone. Only the leading tab talks to the server.
   */
  tabs?: TabCoordinator;
  /**
   * Keep the notification stream open (if the transport has one) and sync on every poke; on by
   * default. Off, the client syncs only when asked to.
   */
  live?: boolean;
}

/** The stream was silent for three heartbeat intervals: the connection is taken for dead. */
class StreamSilent extends Error {
  constructor() {
    super('The notification stream went silent');
    this.name = 'StreamSilent';
  }
}

/** Heartbeat intervals of silence after which the stream is taken for dead and reopened. */
const SILENT_HEARTBEATS = 3;

class MapTx implements MutatorTx {
  constructor(
    private readonly state: Map<string, Row>,
    private readonly time: string,
  ) {}

  now(): string {
    return this.time;
  }

  get(entity: EntityName, id: string): Row | undefined {
    return this.state.get(`${entity}/${id}`);
  }

  put(entity: EntityName, id: string, row: Row): void {
    this.state.set(`${entity}/${id}`, row);
  }

  insert(entity: EntityName, id: string, row: Row): void {
    const key = `${entity}/${id}`;
    if (this.state.has(key)) throw new MutationRejected('ID_CONFLICT', `${entity} ${id} already exists`);
    this.state.set(key, row);
  }

  del(entity: EntityName, id: string): void {
    this.state.delete(`${entity}/${id}`);
  }

  partsOf(ticketId: string): Row[] {
    return partsInState(this.state, ticketId);
  }
}

function applyLocally(state: Map<string, Row>, m: Mutation, time: string): void {
  try {
    MUTATORS[m.name].apply(new MapTx(state, time), m.args);
  } catch (err) {
    if (!(err instanceof MutationRejected)) throw err;
  }
}

/**
 * The arguments exactly as the server will receive them: a JSON round trip of `args`. Queueing the
 * snapshot keeps later changes the caller makes to the object out of the queue, makes the client
 * apply the same values as the server (JSON drops `undefined`, turns NaN into null, ...), and makes
 * an unsendable value fail here once instead of in every push of the queue behind it.
 */
function wireArgs(args: Record<string, unknown>): Record<string, unknown> {
  const json = JSON.stringify(args) as string | undefined;
  const snapshot: unknown = json === undefined ? undefined : JSON.parse(json);
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new TypeError('Mutation arguments must serialise to a JSON object');
  }
  return snapshot as Record<string, unknown>;
}

/** A mutation of the queue that the server has not answered yet. */
function isUnsent(q: StoredMutation): boolean {
  return q.appliedAt === undefined && !q.awaitingPull;
}

/**
 * The sync client: a durable queue of mutations applied optimistically on top of the server's rows,
 * a push of the queue and a pull of the change log. Its whole state is in its storage (IndexedDB in
 * the browser) and every change of it is one atomic write, so a page that reloads or closes at any
 * point loses no queued mutation and repeats none (F-10).
 */
export class SyncClient {
  private readonly transport: Transport;
  private readonly storage: SyncStorage;
  private readonly clock: SyncClock;
  private readonly requestTimeoutMs: number;
  private readonly backoff: BackoffPolicy;
  private readonly random: () => number;
  /** Failed syncs in a row: the exponent of the next retry delay. */
  private failures = 0;
  private readonly initialClientId: ClientId | undefined;
  private readonly live: boolean;
  private readonly newClientId: () => ClientId;
  private readonly tabs: TabCoordinator;
  /**
   * Whether this tab leads: only the leader pushes, pulls and keeps the stream open, so the tabs of
   * one client id never send its queue at the same time. A follower queues its mutations in the
   * shared storage and shows what the leader stores (F-11).
   */
  private leader = false;
  private unsubscribeTabs: () => void = () => undefined;
  /** The stream's watchdog and reconnect delay, cleared on dispose. */
  private readonly streamTimers = new Set<TimerHandle>();
  /** '' until the stored state is loaded. */
  private id: ClientId | '' = '';
  private base = new Map<string, Row>();
  private cursor: Version = asVersion(0);
  private lastMutationId: LastMutationId = 0;
  private pending: StoredMutation[] = [];
  /**
   * UTF-8 bytes of each queued mutation's JSON, for splitting the queue into pushes. Keyed by the
   * mutation itself, so an entry goes with its mutation once that leaves the queue (or the queue is
   * read again, or renumbered), however long the page stays open.
   */
  private readonly bytes = new WeakMap<Mutation, number>();
  /**
   * Whether `base` and `cursor` hold a state read from the server. A client without one, and one
   * whose cursor the server no longer serves (410 RESET_REQUIRED), loads a snapshot instead of
   * reading the change log from the start.
   */
  private hasState = false;
  /** The sites whose rows `base` holds completely (with the cursor, see `SyncMeta.sites`). */
  private sites: ReadonlySet<string> = new Set();
  private listeners = new Set<() => void>();
  private currentStatus: SyncStatus = 'idle';
  /** What waits for the server to accept the credentials again (see untilCredentialsAccepted). */
  private readonly credentialWaiters = new Set<() => void>();
  /** Syncs the server accepted, counted so the stream can tell whether one came after its request. */
  private acceptedSyncs = 0;
  private rejected: RejectedMutation[] = [];
  private me: Profile | null = null;
  /** The last failed read of the profile: for which sites, and when to ask again (see refreshProfile). */
  private profileFailed: { sites: string; retryAt: number } | undefined;
  private lastError: SyncError | undefined;
  private changeCount = 0;
  private retryTimer: TimerHandle | undefined;
  /**
   * Until when (on the client's clock) the server asked for no request (429 or 503 with
   * `Retry-After`): no sync starts before it, whatever asks for one (a change, a poke, `online`); the
   * retry timer then sends everything that waited. 0 when the server asked for nothing.
   */
  private notBefore = 0;
  private inFlight: Promise<void> | undefined;
  /**
   * A sync was asked for while one was running: run another once it ends. The running one may have
   * read its pull page before the change that prompted the request committed.
   */
  private again = false;
  private disposed = false;
  /**
   * Aborted when the client is disposed, or can no longer sync (an update is required): it aborts
   * every request and the stream, and gives up leadership or the place in line, so that another tab,
   * a newer app's among them, takes over.
   */
  private readonly leadership = new AbortController();
  /**
   * Resolves once the stored state is loaded; every operation waits for it. It does not reject: a
   * storage that cannot be read leaves the client in the status `error` (see `syncError`).
   */
  readonly ready: Promise<void>;

  constructor(opts: SyncClientOptions) {
    this.transport = opts.transport;
    this.storage = opts.storage;
    this.clock = opts.clock ?? systemClock;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.backoff = opts.backoff ?? DEFAULT_BACKOFF;
    this.random = opts.random ?? Math.random;
    this.initialClientId = opts.clientId;
    this.live = opts.live ?? true;
    this.newClientId = opts.newClientId ?? randomClientId;
    this.tabs = opts.tabs ?? soloTab();
    this.ready = this.load().then(() => {
      if (this.leader) this.startStream();
    });
  }

  /** The client id the server knows this client by ('' until `ready`). */
  get clientId(): ClientId | '' {
    return this.id;
  }

  private async load(): Promise<void> {
    try {
      const state = await this.storage.load();
      this.id = state.meta.clientId ?? (await this.storage.ensureClientId(this.initialClientId ?? this.newClientId()));
      this.lastMutationId = state.meta.lastMutationId;
      this.pending = state.pending;
      this.rejected = state.rejections;
      if (state.meta.cursor !== null && state.meta.sites !== null) {
        this.cursor = state.meta.cursor;
        this.sites = new Set(state.meta.sites);
        this.base = state.base;
        this.hasState = true;
      }
      this.retiring = state.meta.retiring;
      this.me = state.meta.profile;
      const refused = state.meta.updateRequired;
      if (refusesThisApp(refused)) this.updateRequired = refused;
      else if (refused) await this.storage.commit({ meta: { updateRequired: null } });
      this.updateRequired ??= requiredByQueue(this.pending);
      if (this.updateRequired) this.currentStatus = 'update-required';
      this.unsubscribeTabs = this.tabs.subscribe((message) => void this.onTabMessage(message));
      // A tab that cannot sync does not ask to lead: it would keep a newer app's tab from it.
      if (!this.updateRequired) {
        const leads = await this.tabs.claim(this.leadership.signal, () => void this.takeOver());
        // Leadership may have been given up while the answer was on its way.
        this.leader = leads && !this.leadership.signal.aborted;
      }
    } catch (err) {
      this.broken = new StorageFailure(err);
      this.lastError = syncErrorOf(this.broken);
      this.currentStatus = 'error';
    }
    this.emit();
  }

  /** Whether this tab leads (see `tabs`). */
  get isLeader(): boolean {
    return this.leader;
  }

  private startStream(): void {
    if (this.live && this.leader && !this.broken && !this.disposed && this.transport.stream) void this.runStream();
  }

  /** The tab that led went away: this one leads now, from what is stored, and sends what waits. */
  private async takeOver(): Promise<void> {
    if (this.disposed || this.leadership.signal.aborted) return;
    this.leader = true;
    await this.reloadState(true).catch(() => undefined);
    // The stored state may say that this app cannot sync either: it has then given leadership up.
    if (!this.leader) return;
    this.startStream();
    void this.sync();
  }

  /**
   * Reads the stored state again (another tab changed it). The rows and the cursor are only reread
   * when another tab may have written them, that is when this one does not lead.
   */
  private async reloadState(everything: boolean): Promise<void> {
    const state = everything ? await this.storage.load() : { ...(await this.storage.loadQueue()), meta: undefined };
    if (this.disposed) return;
    if (state.meta) {
      this.id = state.meta.clientId ?? this.id;
      this.lastMutationId = state.meta.lastMutationId;
      this.retiring = state.meta.retiring;
      this.me = state.meta.profile;
      if (state.meta.cursor !== null && state.meta.sites !== null) {
        this.cursor = state.meta.cursor;
        this.sites = new Set(state.meta.sites);
        this.base = state.base;
        this.hasState = true;
      }
    }
    this.pending = state.pending;
    this.rejected = state.rejections;
    const refused = state.meta?.updateRequired ?? null;
    const required = refusesThisApp(refused) ? refused : requiredByQueue(this.pending);
    if (required) this.stopForUpdate(required);
    this.emit();
  }

  /** Reads the queue and the rejections as stored (other tabs add to them). */
  private async readQueue(): Promise<Awaited<ReturnType<SyncStorage['loadQueue']>>> {
    let stored: Awaited<ReturnType<SyncStorage['loadQueue']>>;
    try {
      stored = await this.storage.loadQueue();
    } catch (err) {
      throw new StorageFailure(err);
    }
    if (this.disposed) throw new ClientDisposed();
    return stored;
  }

  private async onTabMessage(message: TabMessage): Promise<void> {
    if (this.disposed) return;
    switch (message.kind) {
      case 'enqueued':
      case 'changed':
        await this.reloadState(!this.leader).catch(() => undefined);
        if (this.leader && message.kind === 'enqueued') void this.start();
        return;
      case 'sync':
        if (this.leader) void this.sync();
        return;
      case 'status':
        // A tab that cannot sync keeps its own status, whatever the one that leads now reports.
        if (this.leader || this.updateRequired || !isSyncStatus(message.status)) return;
        this.lastError = message.error ?? undefined;
        this.setStatus(message.status);
        return;
    }
  }

  /** Set when the storage could not be read: the client cannot work. */
  private broken: StorageFailure | undefined;
  /** Set when the server refused this protocol version: no request is made until the app is updated. */
  private updateRequired: UpdateRequired | null = null;
  /** A client id being given up after a 409 (stored, so a restart finishes the recovery). */
  private retiring: ClientId | null = null;

  get status(): SyncStatus {
    return this.currentStatus;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  /**
   * How many queued mutations the server has not applied yet, read from the storage: what deleting
   * the storage (signing out) would lose. It counts what other tabs queued before this one was told,
   * which {@link pendingCount} does not, and leaves out what the server applied and the client only
   * waits to pull. Rejects with a {@link StorageFailure} when the queue cannot be read.
   */
  async unsyncedCount(): Promise<number> {
    await this.ready;
    if (this.broken) throw this.broken;
    const { pending } = await this.readQueue();
    return pending.filter(isUnsent).length;
  }

  /**
   * Whether the client holds a state read from the server: until its first snapshot is stored, an
   * empty view means "not loaded yet", not "nothing there".
   */
  get loaded(): boolean {
    return this.hasState;
  }

  /** See {@link SyncIndicator}. */
  get indicator(): SyncIndicator {
    switch (this.currentStatus) {
      case 'update-required':
      case 'unauthorized':
      case 'error':
      case 'loading':
      case 'offline':
        return this.currentStatus;
      case 'idle':
      case 'syncing':
        if (this.rejected.length > 0) return 'rejected';
        return this.pending.length > 0 ? 'pending' : 'synced';
    }
  }

  /** The protocol range the server accepts, once it refused this app's version; null otherwise. */
  get updateRequiredBy(): UpdateRequired | null {
    return this.updateRequired;
  }

  get rejections(): readonly RejectedMutation[] {
    return this.rejected;
  }

  /**
   * Who the user is and their sites with names, as the server last said (`/me`, read again whenever
   * the sites the client replicates change); null until read once. Kept with the state, so it is
   * there offline.
   */
  get profile(): Profile | null {
    return this.me;
  }

  /**
   * Why the last sync failed, until one succeeds. A `MUTATION_OUT_OF_ORDER` (409) means the server
   * misses mutations this client no longer has (its queue was lost): retrying cannot help, the
   * client's state has to be reloaded.
   */
  get syncError(): SyncError | undefined {
    return this.lastError;
  }

  /** Increases on every state change; usable as a cheap snapshot id for UI bindings. */
  get snapshotVersion(): number {
    return this.changeCount;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Queues a mutation and applies it optimistically, once it is stored: what the user sees survives a
   * reload. Rejects with a TypeError, without queueing anything, when `args` cannot be sent as JSON
   * (a BigInt, a cycle; see {@link wireArgs}) or would not fit in one push, and with a
   * {@link StorageFailure} when the storage refuses the write (the client then reports `STORAGE`).
   */
  async mutate(name: MutatorName, args: Record<string, unknown>, options: MutateOptions = {}): Promise<void> {
    await this.ready;
    if (this.broken) throw this.broken;
    if (this.disposed) throw new ClientDisposed();
    const wire = wireArgs(args);
    if (this.envelopeBytes() + jsonBytes({ id: LONGEST_ID, name, args: wire }) > MAX_PUSH_BODY_BYTES) {
      throw new TypeError(`A mutation may take at most ${MAX_PUSH_BODY_BYTES} bytes of JSON in a push`);
    }
    let queued: StoredMutation;
    try {
      queued = await this.storage.enqueue({
        name,
        args: wire,
        queuedAt: new Date(this.clock.now()).toISOString(),
        ...(options.resolves === undefined ? {} : { resolves: options.resolves }),
      });
    } catch (err) {
      const failure = new StorageFailure(err);
      this.lastError = syncErrorOf(failure);
      this.setStatus('error');
      throw failure;
    }
    if (this.disposed) return;
    // A read of the queue since may already hold it.
    if (!this.pending.some((q) => q.seq === queued.seq)) this.pending.push(queued);
    if (options.resolves !== undefined) this.rejected = this.rejected.filter((r) => r.seq !== options.resolves);
    this.emit();
    if (this.leader) void this.start();
    else this.tabs.post({ kind: 'enqueued' });
  }

  /** Removes every kept rejection (the user has seen them). */
  async dismissRejections(): Promise<void> {
    await this.ready;
    if (this.rejected.length === 0) return;
    await this.commit({ rejections: { clear: true } });
    this.rejected = [];
    this.emit();
  }

  /** Removes one kept rejection (the user has seen it, or answered it another way). */
  async dismissRejection(seq: number): Promise<void> {
    await this.ready;
    if (this.broken) throw this.broken;
    await this.commit({ rejections: { delete: [seq] } });
    this.rejected = this.rejected.filter((r) => r.seq !== seq);
    this.emit();
  }

  /** Server state with all unacknowledged local mutations applied on top. */
  view(): Map<string, Row> {
    const state = new Map(this.base);
    for (const q of this.pending) applyLocally(state, q.mutation, q.queuedAt);
    return state;
  }

  rows(entity: EntityName): Row[] {
    const prefix = `${entity}/`;
    return [...this.view()].filter(([key]) => key.startsWith(prefix)).map(([, row]) => row);
  }

  /**
   * Pushes the queue and pulls the server's changes. Asked for while a sync is running (a
   * notification, a retry), it runs once more after the running one, unless that one failed (then
   * the retry timer runs the next), and resolves when that one ends. While the server asked to wait
   * (`Retry-After`), it sends nothing and resolves at once: the retry timer syncs once the time is up.
   */
  sync(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (!this.leader) {
      // The leading tab syncs for every tab; a follower that is not ready yet knows no leader.
      return this.ready.then(() => {
        if (this.disposed) return undefined;
        if (this.leader) return this.sync();
        this.tabs.post({ kind: 'sync' });
        return undefined;
      });
    }
    const running = this.inFlight;
    if (!running) return this.start();
    this.again = true;
    // The running sync's end starts the next one before this continuation runs.
    return running.then(() => this.inFlight);
  }

  /**
   * Starts a sync unless one is running (the running one sends whatever is queued by then) or the
   * server asked to wait (see `notBefore`).
   */
  private start(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (!this.inFlight && this.clock.now() < this.notBefore) {
      // Held: the retry timer sends what waits once the time is up (one is always set while held).
      this.retryTimer ??= this.clock.setTimeout(() => this.retry(), this.notBefore - this.clock.now());
      return Promise.resolve();
    }
    if (!this.inFlight) {
      this.inFlight = this.runSync().finally(() => {
        this.inFlight = undefined;
        const again = this.again;
        this.again = false;
        // After a failed sync the retry timer runs the next one, with its delay.
        // Nor after a sync that cannot run (an update is required): it would only start again at once.
        const failed = ['offline', 'error', 'update-required', 'unauthorized'].includes(this.currentStatus);
        if ((again || this.unsent().length > 0) && !failed) void this.start();
      });
    }
    return this.inFlight;
  }

  /**
   * Stops all work of the client (its page closes, or another user signs in): aborts every request
   * in flight, cancels the retry, and from now on writes nothing to its storage, whatever answer still
   * arrives.
   */
  dispose(): void {
    this.disposed = true;
    this.leadership.abort();
    if (this.retryTimer) this.clock.clearTimeout(this.retryTimer);
    for (const timer of this.streamTimers) this.clock.clearTimeout(timer);
    this.streamTimers.clear();
    this.listeners.clear();
    // Aborting `leadership` gave it up (or the place in line); another tab takes over.
    this.unsubscribeTabs();
    this.tabs.close();
  }

  /**
   * Runs one request with a signal that aborts when the client is disposed or stops syncing, or the
   * request takes longer than `requestTimeoutMs` (on the client's clock, so tests and the simulation
   * control it). A request that hangs (a half-open connection) then fails like a lost one, and the client retries
   * instead of waiting forever. It resolves only while the client is alive: after `dispose()`
   * it rejects with {@link ClientDisposed}, even if the transport ignored the signal, so no later step
   * stores its answer.
   */
  private async request<T>(send: (init: RequestOptions) => Promise<T>): Promise<T> {
    if (this.leadership.signal.aborted) throw new ClientDisposed();
    const controller = new AbortController();
    let fail: (err: Error) => void = () => undefined;
    const failed = new Promise<never>((_resolve, reject) => (fail = reject));
    // The reason is settled before the abort, so the request ends with it and not with whatever error
    // the aborted transport rejects with.
    const onDispose = () => {
      fail(new ClientDisposed());
      controller.abort();
    };
    this.leadership.signal.addEventListener('abort', onDispose, { once: true });
    const timer = Number.isFinite(this.requestTimeoutMs)
      ? this.clock.setTimeout(() => {
          fail(new RequestTimeout(this.requestTimeoutMs));
          controller.abort();
        }, this.requestTimeoutMs)
      : undefined;
    try {
      return await Promise.race([send({ signal: controller.signal }), failed]);
    } finally {
      if (timer !== undefined) this.clock.clearTimeout(timer);
      this.leadership.signal.removeEventListener('abort', onDispose);
    }
  }

  /**
   * Keeps the notification stream open while the client lives. Every time it opens (`ready`) the
   * client syncs, which fetches what it missed while it was closed; every poke syncs again. A stream
   * silent for {@link SILENT_HEARTBEATS} heartbeat intervals (a dead connection a proxy keeps) is
   * aborted. Whatever ends it, it is reopened after a backoff delay, which restarts once a stream
   * opens. An answer telling the client to update stops it: retrying cannot help.
   */
  private async runStream(): Promise<void> {
    const stream = this.transport.stream?.bind(this.transport);
    if (!stream) return;
    let failures = 0;
    while (!this.leadership.signal.aborted) {
      const controller = new AbortController();
      const onDispose = () => controller.abort();
      this.leadership.signal.addEventListener('abort', onDispose, { once: true });
      // Until `ready` says how often heartbeats come, the stream gets a request's time to open.
      let silenceMs = this.requestTimeoutMs;
      let watchdog: TimerHandle | undefined;
      let silent = false;
      const arm = () => {
        if (watchdog) this.untrack(watchdog);
        if (!Number.isFinite(silenceMs)) return;
        watchdog = this.track(() => {
          silent = true;
          controller.abort();
        }, silenceMs);
      };
      arm();
      const acceptedBefore = this.acceptedSyncs;
      let failure: unknown;
      try {
        await stream(
          (event) => {
            if (event.type === 'ready') {
              silenceMs = SILENT_HEARTBEATS * event.heartbeatMs;
              failures = 0;
              void this.sync();
            } else if (event.type === 'poke') {
              void this.sync();
            }
            arm();
          },
          { signal: controller.signal },
        );
      } catch (err) {
        // An answer of the server says more than the silence that may have aborted the stream meanwhile.
        failure = silent && !(err instanceof TransportError) ? new StreamSilent() : err;
      } finally {
        if (watchdog) this.untrack(watchdog);
        this.leadership.signal.removeEventListener('abort', onDispose);
      }
      if (this.leadership.signal.aborted) return;
      if (failure instanceof TransportError && failure.code === 'CLIENT_UPDATE_REQUIRED') {
        // An idle client may make no other request: this answer is how it learns of it.
        this.lastError = syncErrorOf(failure);
        await this.requireUpdate(failure);
        return;
      }
      // A sync the server accepted after this stream's request was sent says the token is taken now:
      // the refusal is older than that, so the stream reconnects with its backoff like after any failure.
      if (isUnauthorized(failure) && this.acceptedSyncs === acceptedBefore) {
        // Reconnecting cannot help: the stream opens again once a sync is accepted (the user signed in
        // again with a token the server takes), without a backoff delay.
        this.lastError = syncErrorOf(failure);
        this.setStatus('unauthorized');
        await this.untilCredentialsAccepted();
        failures = 0;
        continue;
      }
      // The server answers but holds no stream for this client (the user has as many open as it
      // allows): no poke will say when to pull, so every attempt to reopen pulls, until one opens.
      if (failure instanceof TransportError && failure.status === 429) void this.sync();
      const retryAfterMs = failure instanceof TransportError ? (failure.retryAfterSeconds ?? 0) * 1000 : 0;
      const delay = backoffDelay(failures, this.backoff, this.random, retryAfterMs);
      failures += 1;
      // The listener goes with the wait: one per reconnection would pile up on the client's signal.
      await new Promise<void>((resolve) => {
        const done = () => {
          this.leadership.signal.removeEventListener('abort', done);
          resolve();
        };
        this.track(done, delay);
        this.leadership.signal.addEventListener('abort', done, { once: true });
      });
    }
  }

  /**
   * Resolves once a sync succeeds after the server refused the credentials, or the client stops
   * syncing (the loop that waits then ends at its next check).
   */
  private untilCredentialsAccepted(): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        this.leadership.signal.removeEventListener('abort', done);
        this.credentialWaiters.delete(done);
        resolve();
      };
      this.credentialWaiters.add(done);
      this.leadership.signal.addEventListener('abort', done, { once: true });
    });
  }

  private credentialsAccepted(): void {
    this.acceptedSyncs += 1;
    for (const done of [...this.credentialWaiters]) done();
  }

  /** A timer of the stream, cleared on dispose. */
  private track(callback: () => void, ms: number): TimerHandle {
    const handle = this.clock.setTimeout(() => {
      this.streamTimers.delete(handle);
      callback();
    }, ms);
    this.streamTimers.add(handle);
    return handle;
  }

  private untrack(handle: TimerHandle): void {
    this.clock.clearTimeout(handle);
    this.streamTimers.delete(handle);
  }

  /**
   * Writes a change of the state, in one transaction. A disposed client writes nothing (its
   * successor may already own the storage); a write the storage refuses rejects with
   * {@link StorageFailure}.
   */
  private async commit(change: StateChange): Promise<void> {
    if (this.disposed) throw new ClientDisposed();
    try {
      await this.storage.commit(change);
    } catch (err) {
      throw new StorageFailure(err);
    }
    if (this.disposed) throw new ClientDisposed();
    this.tabs.post({ kind: 'changed' });
  }

  /** Writes what a sync read from the server; nothing once this tab stopped syncing. */
  private commitSynced(change: StateChange): Promise<void> {
    if (this.updateRequired) return Promise.reject(new ClientDisposed());
    return this.commit(change);
  }

  private async runSync(): Promise<void> {
    await this.ready;
    if (this.disposed || this.broken || this.updateRequired) return;
    this.setStatus('syncing');
    try {
      if (this.retiring !== null) await this.recover();
      await this.push().catch(async (err: unknown) => {
        if (isClientForbidden(err)) {
          await this.takeNewClientId();
          await this.push();
          return;
        }
        // The server misses mutations of this client id (a lost queue) or the id was given up: the
        // client continues under a new id and sends what is left.
        if (!isClientGone(err) || !this.transport.retire) throw err;
        await this.giveUpClientId();
        await this.push();
      });
      // The queue the push read may hold a newer format: this app has then stopped syncing.
      if (this.updateRequired) return;
      if (this.hasState) {
        await this.pull().catch(async (err: unknown) => {
          if (isClientForbidden(err)) {
            await this.takeNewClientId();
            await this.pull();
            return;
          }
          if (!isResetRequired(err)) throw err;
          await this.reload();
        });
      } else {
        await this.reload();
      }
      // The stream may have been refused while the last page was being stored.
      if (this.updateRequired) return;
      await this.refreshProfile();
      this.lastError = undefined;
      this.failures = 0;
      this.setStatus('idle');
      this.credentialsAccepted();
    } catch (err) {
      // A disposed client has nobody to report to and nothing to retry; neither has one that stopped
      // syncing while this sync ran.
      if (this.disposed || this.updateRequired) return;
      this.lastError = syncErrorOf(err);
      if (err instanceof TransportError && err.code === 'CLIENT_UPDATE_REQUIRED') {
        await this.requireUpdate(err);
        return;
      }
      if (isUnauthorized(err)) {
        // No retry: the next sync is the user's (a change, a reload) and gets the same answer until the
        // token is accepted again. The stream waits for that too (see runStream).
        if (this.retryTimer) this.clock.clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
        this.setStatus('unauthorized');
        return;
      }
      // What the server said was not stored: the client is not in sync, whatever the network does.
      this.setStatus(err instanceof StorageFailure ? 'error' : 'offline');
      this.scheduleRetry(err);
    }
  }

  /**
   * The server refused this protocol version: stored, so a reload does not try again, and no request
   * is made until the app is updated (its next version clears it). The queue stays for that app.
   */
  private async requireUpdate(err: TransportError): Promise<void> {
    if (this.updateRequired) return;
    const range = (n: unknown) => (typeof n === 'number' && Number.isSafeInteger(n) ? n : PROTOCOL_VERSION + 1);
    this.updateRequired = { version: PROTOCOL_VERSION, min: range(err.details?.min), max: range(err.details?.max) };
    this.setStatus('update-required');
    await this.commit({ meta: { updateRequired: this.updateRequired } }).catch(() => undefined);
    // Given up only once the refusal is stored: the tab that takes over reads it.
    this.giveUpLeadership();
  }

  /** This app cannot sync any more, for a reason the other tabs can read in the storage. */
  private stopForUpdate(required: UpdateRequired): void {
    if (this.updateRequired) return;
    this.updateRequired = required;
    this.setStatus('update-required');
    this.giveUpLeadership();
  }

  /** From now on this tab makes no request: it leaves the lead, or the line, to the others. */
  private giveUpLeadership(): void {
    this.leader = false;
    if (this.retryTimer) this.clock.clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.leadership.abort();
  }

  /**
   * Starts the recovery from a 409 MUTATION_OUT_OF_ORDER (or a retired id): the server misses
   * mutations of this client id that the client no longer has, and renumbering them under the same id
   * could let a late copy of an old request apply one twice. The id is given up instead: the intent
   * is stored first (a restart finishes the recovery), then {@link recover}.
   */
  private async giveUpClientId(): Promise<void> {
    const old = this.loadedClientId();
    this.retiring = old;
    await this.commitSynced({ meta: { retiring: old } });
    await this.recover();
  }

  /**
   * Retires the old id on the server (nothing new is applied under it from then on, so no late copy
   * can apply), learns what became of the mutations the server handled under it (see
   * {@link collectOutcomes}), then continues under a new id: the others are renumbered from 1.
   */
  private async recover(): Promise<void> {
    const old = this.retiring;
    const retire = this.transport.retire?.bind(this.transport);
    if (old === null || !retire) return;
    const { lastMutationId } = await this.request((init) => retire(old, init));
    if (this.updateRequired) throw new ClientDisposed();
    await this.collectOutcomes(old, lastMutationId);
    const fresh = this.newClientId();
    try {
      await this.storage.restartClient(fresh, lastMutationId);
    } catch (err) {
      throw new StorageFailure(err);
    }
    const state = await this.storage.load();
    this.id = fresh;
    this.retiring = null;
    this.pending = state.pending;
    this.lastMutationId = 0;
    this.emit();
  }

  /**
   * The mutations of the queue the server handled under the retired id `old`, up to `handled`, whose
   * answer the client never got (it was lost, or the push carrying it ended in the 409): applied or
   * rejected, nobody knows. Sent again under the old id, they are answered with the stored outcome,
   * since the server answers copies of handled mutations even under a retired id; so a rejection
   * reaches the user instead of vanishing. A copy whose outcome the server no longer keeps (older than
   * its retention) is taken as applied and waits for a pull, as before; nothing is applied again.
   */
  private async collectOutcomes(old: ClientId, handled: LastMutationId): Promise<void> {
    for (;;) {
      const unknown = this.unsent().filter((q) => q.mutation.id <= handled);
      if (unknown.length === 0) return;
      const batch = this.nextBatch(unknown);
      if (batch.length === 0) return;
      const resp = await this.request((init) =>
        this.transport.push({ clientId: old, mutations: batch.map((q) => q.mutation) }, init),
      );
      await this.acknowledge(batch, resp, 'assume-applied');
    }
  }

  /**
   * The server refused this client id: another user owns it (403 CLIENT_FORBIDDEN). Nothing of this
   * client was ever applied under it (the refusal comes before anything is applied), so the client
   * continues under a new id with its whole queue renumbered from 1; it cannot retire an id it does not
   * own, and needs not to.
   */
  private async takeNewClientId(): Promise<void> {
    const fresh = this.newClientId();
    try {
      await this.storage.restartClient(fresh, 0);
    } catch (err) {
      throw new StorageFailure(err);
    }
    const state = await this.storage.load();
    if (this.disposed) throw new ClientDisposed();
    this.id = fresh;
    this.pending = state.pending;
    this.lastMutationId = 0;
    this.emit();
  }

  /** The client id, which every sync has: it runs only once the stored state is loaded. */
  private loadedClientId(): ClientId {
    if (this.id === '') throw new Error('The sync client has no client id yet');
    return this.id;
  }

  /** Bytes of a push body with no mutations. */
  private envelopeBytes(): number {
    return jsonBytes({ clientId: this.id, mutations: [] });
  }

  private bytesOf(q: StoredMutation): number {
    let bytes = this.bytes.get(q.mutation);
    if (bytes === undefined) {
      bytes = jsonBytes(q.mutation);
      this.bytes.set(q.mutation, bytes);
    }
    return bytes;
  }

  /**
   * The head of the queue that fits in one push: at most {@link MAX_PUSH_MUTATIONS} mutations and
   * {@link MAX_PUSH_BODY_BYTES} bytes. `mutate` refuses a mutation that does not fit on its own, so
   * the batch is never empty while the queue is not. Mutations in a format this code does not know
   * (queued by a newer app) are not sent.
   */
  private nextBatch(candidates: readonly StoredMutation[] = this.unsent()): StoredMutation[] {
    const batch: StoredMutation[] = [];
    let bytes = this.envelopeBytes();
    for (const q of candidates) {
      if (q.v > MUTATION_FORMAT_VERSION) break;
      // A comma separates every mutation after the first.
      const added = this.bytesOf(q) + (batch.length > 0 ? 1 : 0);
      if (batch.length === MAX_PUSH_MUTATIONS || bytes + added > MAX_PUSH_BODY_BYTES) break;
      batch.push(q);
      bytes += added;
    }
    return batch;
  }

  /** Mutations the server has not answered yet. */
  private unsent(): StoredMutation[] {
    return this.pending.filter(isUnsent);
  }

  private async push(): Promise<void> {
    // The queue as stored: other tabs of the user add to it (see `tabs`), and a push must send every
    // mutation up to the last one it sends, or the server sees a gap. The batch is taken in the same
    // step as the read, with no await between, so no mutation queued meanwhile slips into it.
    const stored = await this.readQueue();
    this.pending = stored.pending;
    this.rejected = stored.rejections;
    const required = requiredByQueue(this.pending);
    if (required) {
      this.stopForUpdate(required);
      return;
    }
    const batch = this.nextBatch();
    if (batch.length === 0) return;
    const clientId = this.loadedClientId();
    const resp = await this.request((init) =>
      this.transport.push({ clientId, mutations: batch.map((q) => q.mutation) }, init),
    );
    await this.acknowledge(batch, resp, 'keep');
  }

  /**
   * Stores what a push answer says of each mutation of its batch: a rejection goes to the list the
   * user sees, an applied one waits for the pull that brings its change, or is done. A mutation the
   * answer does not mention stays queued (`keep`), or, for copies sent under a retired id whose
   * outcome the server no longer has, is taken as applied and waits for a pull (`assume-applied`).
   * The last mutation id is the client's only for an answer under its own id.
   */
  private async acknowledge(
    batch: readonly StoredMutation[],
    resp: PushResponse,
    unanswered: 'keep' | 'assume-applied',
  ): Promise<void> {
    const sent = new Map(batch.map((q) => [q.mutation.id, q]));
    const done = new Set<number>();
    const updated: StoredMutation[] = [];
    const rejections: Array<Omit<StoredRejection, 'seq'>> = [];
    const answered = new Set<number>();
    for (const r of resp.results) {
      const queued = sent.get(r.id);
      if (!queued) continue;
      answered.add(r.id);
      if (r.status === 'rejected') {
        rejections.push({
          mutation: queued.mutation,
          code: r.code,
          message: r.message,
          ...(r.details === undefined ? {} : { details: r.details }),
        });
        done.add(queued.seq);
      } else if (r.version === undefined && r.status === 'duplicate') {
        updated.push({ ...queued, awaitingPull: true });
      } else if (r.version === undefined || r.version <= this.cursor) {
        // Nothing to wait for: the mutation changed nothing, or the client has its change already.
        done.add(queued.seq);
      } else {
        updated.push({ ...queued, appliedAt: r.version });
      }
    }
    if (unanswered === 'assume-applied') {
      for (const q of batch) if (!answered.has(q.mutation.id)) updated.push({ ...q, awaitingPull: true });
    }
    const own = unanswered === 'keep';
    const lastMutationId = own
      ? asLastMutationId(Math.max(this.lastMutationId, resp.lastMutationId))
      : this.lastMutationId;
    // Stored at once, with the last id the server handled: after a reload, ids continue after it, so
    // a new mutation is never answered as a duplicate of an old one (F-30).
    await this.commitSynced({
      pending: { put: updated, delete: [...done] },
      rejections: { add: rejections },
      ...(own ? { meta: { lastMutationId, nextMutationIdAtLeast: asMutationId(lastMutationId + 1) } } : {}),
    });
    const replaced = new Map(updated.map((q) => [q.seq, q]));
    this.pending = this.pending.filter((q) => !done.has(q.seq)).map((q) => replaced.get(q.seq) ?? q);
    this.lastMutationId = lastMutationId;
    this.emit();
    // Read back for the `seq` the storage gave each (last: the state above is stored and shown).
    if (rejections.length > 0) {
      this.rejected = (await this.readQueue()).rejections;
      this.emit();
    }
  }

  /**
   * Pulls the log page by page up to the head of the first page's snapshot, and no further: under
   * writes faster than a page per request `hasMore` stays true for good, and a sync that waited for
   * it would never end, nor push again (N-1). What came after is the next sync's.
   */
  private async pull(): Promise<void> {
    let first: PullResponse | undefined;
    let missing: string[] = [];
    for (;;) {
      const from = this.cursor;
      const clientId = this.loadedClientId();
      const resp = await this.request((init) => this.transport.pull(from, clientId, PAGE_SIZE, init));
      first ??= resp;
      // What waited for a pull was handled before this one started, so before its first page.
      const settled = this.settled(resp, resp.nextCursor, first.head, first);
      const { loaded, added } = this.coverage(resp.sites);
      const effect = pageEffect(this.base, resp, loaded);
      const reasons = await this.withholdRejections(resp.sites);
      await this.commitSynced({
        base: stored(effect),
        pending: { delete: settled.dropped },
        ...(reasons.update.length > 0 ? { rejections: { update: reasons.update } } : {}),
        meta: { cursor: resp.nextCursor, sites: sorted(loaded), ...settled.meta },
        // Lost on a crash, the page is pulled again: the cursor is written with it.
        durability: 'relaxed',
      });
      this.withholdKept(reasons.lost);
      applyEffect(this.base, effect);
      this.cursor = resp.nextCursor;
      this.sites = loaded;
      this.apply(settled);
      this.emit();
      missing = added;
      if (!resp.hasMore || this.cursor >= first.head) break;
    }
    if (missing.length > 0) await this.loadSites(missing);
  }

  /** Of the sites a page lists, those whose rows this client holds and those it still has to load. */
  /**
   * What losing access to sites does to the kept rejections (task 3.3.4): the server's message and
   * details of one that concerns a site the user can no longer access may show that site's rows, so
   * they give way to {@link WITHHELD_REJECTION_MESSAGE}; the code, the outcome of the user's own
   * mutation, stays. Read from the storage, so that a rejection another tab dismissed meanwhile is
   * not written back. Asked before the page that drops the sites' rows is applied.
   */
  private async withholdRejections(live: readonly string[]): Promise<{ update: StoredRejection[]; lost: Set<string> }> {
    const known = new Set(this.sites);
    for (const row of this.base.values()) {
      const site = siteOfRow(row);
      if (site !== undefined) known.add(site);
    }
    const stays = new Set(live);
    const lost = new Set([...known].filter((site) => !stays.has(site)));
    if (lost.size === 0) return { update: [], lost };
    const { rejections } = await this.readQueue();
    const update = rejections.filter((r) => !isWithheld(r) && concernsSites(r, this.base, lost)).map(withheld);
    return { update, lost };
  }

  /** The same for the rejections in memory, once the stored ones are written (before the rows change). */
  private withholdKept(lost: ReadonlySet<string>): void {
    if (lost.size === 0) return;
    this.rejected = this.rejected.map((r) => (!isWithheld(r) && concernsSites(r, this.base, lost) ? withheld(r) : r));
  }

  /**
   * Reads `/me` again when the sites the client replicates are not the ones its profile names (the
   * first sync, a grant or a revocation): the names of the sites, for the user to pick one offline.
   */
  private async refreshProfile(): Promise<void> {
    const me = this.transport.me?.bind(this.transport);
    if (!me) return;
    const named = sorted((this.me?.sites ?? []).map((s) => s.id));
    const replicated = sorted(this.sites);
    if (this.me !== null && named.join() === replicated.join()) return;
    // After a failure, asked again once the sites change or a backoff ceiling later, not at every sync.
    const key = replicated.join();
    if (this.profileFailed?.sites === key && this.clock.now() < this.profileFailed.retryAt) return;
    let profile: Profile;
    try {
      profile = await this.request((init) => me(init));
    } catch (err) {
      // The names are for display: without them the sync still succeeded, and the next one asks
      // again. What says the client cannot sync (credentials, an update, dispose) still counts.
      if (err instanceof ClientDisposed || isUnauthorized(err)) throw err;
      if (err instanceof TransportError && err.code === 'CLIENT_UPDATE_REQUIRED') throw err;
      this.profileFailed = { sites: key, retryAt: this.clock.now() + this.backoff.capMs };
      return;
    }
    this.profileFailed = undefined;
    await this.commitSynced({ meta: { profile } });
    this.me = profile;
    this.emit();
  }

  private coverage(live: readonly string[]): { loaded: Set<string>; added: string[] } {
    return { loaded: intersect(this.sites, live), added: live.filter((s) => !this.sites.has(s)) };
  }

  /**
   * Loads sites the user was granted (task 3.3.4): a snapshot of these sites only, into a separate
   * map, then the log from the client's cursor, whose changes of these sites go to that map too, until
   * the cursor reaches the highest head of the snapshot's pages; then the rows of these sites are
   * installed with that page, in one write. The proof is the full snapshot's (see `loadSnapshot`):
   * the log replays in commit order every change after the cursor, a row's last change included, so
   * a page row older or newer than it ends as the server's; and the changes up to the cursor are in
   * the snapshot, which started after the client read them. Interrupted, nothing of these sites was
   * stored and the next sync loads them again. More sites than a request may name reload everything.
   */
  private async loadSites(sites: readonly string[]): Promise<void> {
    if (sites.length > MAX_SNAPSHOT_SITES) {
      await this.reload();
      return;
    }
    const staged = new Map<string, Row>();
    let wanted: Set<string> = new Set(sites);
    let page = await this.request((init) => this.transport.snapshot({ limit: PAGE_SIZE, sites }, init));
    const { watermark } = page;
    let consistentAt = page.head;
    for (;;) {
      if (page.head > consistentAt) consistentAt = page.head;
      wanted = intersect(wanted, page.sites);
      for (const row of page.rows) {
        if (wanted.has(row.siteId)) staged.set(`${row.entity}/${row.id}`, row.data);
      }
      if (page.next === null) break;
      const after = page.next;
      page = await this.request((init) => this.transport.snapshot({ watermark, after, limit: PAGE_SIZE, sites }, init));
    }
    keepSites(staged, wanted);
    let first: PullResponse | undefined;
    for (;;) {
      const from = this.cursor;
      const clientId = this.loadedClientId();
      const resp = await this.request((init) => this.transport.pull(from, clientId, PAGE_SIZE, init));
      first ??= resp;
      const settled = this.settled(resp, resp.nextCursor, first.head, first);
      wanted = intersect(wanted, resp.sites);
      applySiteChanges(staged, resp.changes, wanted);
      keepSites(staged, wanted);
      const { loaded } = this.coverage(resp.sites);
      const effect = pageEffect(this.base, resp, loaded);
      const done = !resp.hasMore || resp.nextCursor >= consistentAt;
      if (done) {
        // The sites' rows are one state of the server now: installed with this page.
        for (const [key, row] of this.base) {
          const site = siteOfRow(row);
          if (site !== undefined && wanted.has(site) && !staged.has(key)) effect.set(key, null);
        }
        for (const [key, row] of staged) effect.set(key, row);
      }
      const covered = done ? new Set([...loaded, ...wanted]) : loaded;
      const reasons = await this.withholdRejections(resp.sites);
      await this.commitSynced({
        base: stored(effect),
        pending: { delete: settled.dropped },
        ...(reasons.update.length > 0 ? { rejections: { update: reasons.update } } : {}),
        meta: { cursor: resp.nextCursor, sites: sorted(covered), ...settled.meta },
        durability: 'relaxed',
      });
      this.withholdKept(reasons.lost);
      applyEffect(this.base, effect);
      this.cursor = resp.nextCursor;
      this.sites = covered;
      this.apply(settled);
      this.emit();
      if (done) {
        // Granted while these loaded: the next run loads them.
        if (resp.sites.some((s) => !covered.has(s))) this.again = true;
        return;
      }
    }
  }

  /**
   * What a pull page settles at `cursor`: the server's last handled id, and the pending mutations
   * whose effect the client then has. Every change of a mutation the server had handled before a read
   * is at or below the head of that read. Reaching such a head therefore settles the mutation even
   * while others write faster than a page per request and no page is the last one: `handledBy` is
   * one for the mutations already waiting for a pull, and the head of `first`, the first page read,
   * for those its last applied id covers.
   */
  private settled(resp: PullResponse, cursor: Version, handledBy: Version, first: PullResponse) {
    const lastMutationId = asLastMutationId(Math.max(this.lastMutationId, resp.lastMutationId));
    const dropped = this.pending
      .filter((q) => {
        if (q.appliedAt !== undefined) return q.appliedAt <= cursor;
        if (q.awaitingPull) return !resp.hasMore || cursor >= handledBy;
        // A mutation whose answer was lost: the last page comes from the same snapshot as the
        // client's last applied id, so every change of those mutations is in the pages read.
        if (!resp.hasMore && q.mutation.id <= resp.lastMutationId) return true;
        return cursor >= first.head && q.mutation.id <= first.lastMutationId;
      })
      .map((q) => q.seq);
    return { dropped, meta: { lastMutationId, nextMutationIdAtLeast: asMutationId(lastMutationId + 1) } };
  }

  private apply(settled: { dropped: number[]; meta: { lastMutationId: LastMutationId } }): void {
    const dropped = new Set(settled.dropped);
    this.pending = this.pending.filter((q) => !dropped.has(q.seq));
    this.lastMutationId = settled.meta.lastMutationId;
  }

  /**
   * Replaces the client's state with the server's: a snapshot (see {@link loadSnapshot}), started
   * again if the server answers RESET_REQUIRED while it is read.
   */
  private async reload(): Promise<void> {
    if (this.updateRequired) return;
    this.setStatus('loading');
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.loadSnapshot();
        return;
      } catch (err) {
        if (!isResetRequired(err) || attempt >= MAX_SNAPSHOT_ATTEMPTS) throw err;
      }
    }
  }

  /**
   * Reads every page of a snapshot and then the change log from its watermark up to the highest head
   * of the pages into a separate map, and only then makes it the base, with the cursor and the pending
   * mutations settled by the last pull page. Rows of a page may already hold changes after the watermark; the log replays them in
   * commit order, so the staged state ends as the server's, and nothing in between ever reaches the
   * view. The queue is kept: the view is the new base with the remaining pending mutations applied on
   * top (a rebase). An interruption leaves the previous state in place; the next sync starts over.
   */
  private async loadSnapshot(): Promise<void> {
    const staged = new Map<string, Row>();
    let page = await this.request((init) => this.transport.snapshot({ limit: PAGE_SIZE }, init));
    const { watermark } = page;
    // The point of consistency: no row read holds a change after it (SnapshotPage.head).
    let consistentAt = page.head;
    // Sites every page and every pull of the tail served: only their rows are complete. A site
    // granted in between is loaded by the next sync (see loadSites), one revoked is dropped.
    let covered: Set<string> = new Set(page.sites);
    for (;;) {
      if (page.head > consistentAt) consistentAt = page.head;
      covered = intersect(covered, page.sites);
      for (const row of page.rows) staged.set(`${row.entity}/${row.id}`, row.data);
      if (page.next === null) break;
      const after = page.next;
      page = await this.request((init) => this.transport.snapshot({ watermark, after, limit: PAGE_SIZE }, init));
    }
    let cursor = watermark;
    let first: PullResponse | undefined;
    let last: PullResponse;
    do {
      const from = cursor;
      const clientId = this.loadedClientId();
      last = await this.request((init) => this.transport.pull(from, clientId, PAGE_SIZE, init));
      first ??= last;
      covered = intersect(covered, last.sites);
      applySiteChanges(staged, last.changes, covered);
      cursor = last.nextCursor;
      // Once the log is read up to the point of consistency the staged rows are one state of the
      // server: installed now, however fast others write meanwhile (waiting for a page without more
      // changes never ends under constant writes, №2). The rest comes with the next pulls.
    } while (last.hasMore && cursor < consistentAt);
    // What waited for a pull was handled before the first page of the snapshot was read.
    const settled = this.settled(last, cursor, consistentAt, first);
    keepSites(staged, covered);
    const reasons = await this.withholdRejections(last.sites);
    await this.commitSynced({
      base: { replace: true, put: [...staged] },
      pending: { delete: settled.dropped },
      ...(reasons.update.length > 0 ? { rejections: { update: reasons.update } } : {}),
      meta: { cursor, sites: sorted(covered), ...settled.meta },
      durability: 'relaxed',
    });
    this.withholdKept(reasons.lost);
    this.base = staged;
    this.cursor = cursor;
    this.sites = covered;
    this.hasState = true;
    if (last.sites.some((s) => !covered.has(s))) this.again = true;
    this.apply(settled);
    this.emit();
  }

  private setStatus(status: SyncStatus): void {
    if (this.currentStatus === status) return;
    this.currentStatus = status;
    if (this.leader) {
      const error = this.lastError ? { status: this.lastError.status, code: this.lastError.code } : null;
      this.tabs.post({ kind: 'status', status, error });
    }
    this.emit();
  }

  /**
   * Retries after a failed sync, with exponential backoff and full jitter (see {@link backoffDelay}):
   * never sooner than a `Retry-After` the server sent. A successful sync resets the delay.
   */
  private scheduleRetry(err: unknown): void {
    if (this.disposed) return;
    if (this.retryTimer) this.clock.clearTimeout(this.retryTimer);
    const retryAfterMs = err instanceof TransportError ? (err.retryAfterSeconds ?? 0) * 1000 : 0;
    const delay = backoffDelay(this.failures, this.backoff, this.random, retryAfterMs);
    this.failures += 1;
    // The timer is due no earlier than this (the delay is at least the one asked for).
    this.notBefore = retryAfterMs > 0 ? this.clock.now() + retryAfterMs : 0;
    this.retryTimer = this.clock.setTimeout(() => this.retry(), delay);
  }

  /**
   * The retry timer: set for no sooner than the wait the server asked for, it ends the wait itself,
   * also when it fires a moment early by the clock (timers may be rounded).
   */
  private retry(): void {
    this.retryTimer = undefined;
    this.notBefore = 0;
    void this.sync();
  }

  private emit(): void {
    this.changeCount += 1;
    for (const listener of this.listeners) listener();
  }
}

/** A new client id: a random UUID (browsers expose it in secure contexts only, see README). */
function randomClientId(): ClientId {
  return asClientId(globalThis.crypto.randomUUID());
}
