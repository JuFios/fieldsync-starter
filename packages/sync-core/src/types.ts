export type EntityName = 'ticket' | 'part';

/**
 * A position in the server's change log: a change's version, a cursor, a snapshot watermark, the
 * floor. Branded so that it cannot be mixed up with the other integers of the protocol (mutation
 * ids above all) without the compiler noticing; on the wire it is a plain JSON number.
 */
export type Version = number & { readonly __brand: 'Version' };

/** A version from a number: a non-negative integer that JSON carries exactly. Throws a RangeError otherwise. */
export function asVersion(n: number): Version {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`not a change-log version: ${n}`);
  return n as Version;
}

/**
 * The id a client gives one of its mutations: 1, 2, 3, … per client id. Branded like
 * {@link Version}; on the wire it is a plain JSON number.
 */
export type MutationId = number & { readonly __brand: 'MutationId' };

/** Whether a value is a mutation id: a positive integer that JSON carries exactly. */
export function isMutationId(value: unknown): value is MutationId {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** A mutation id from a number, see {@link isMutationId}. Throws a RangeError otherwise. */
export function asMutationId(n: number): MutationId {
  if (!isMutationId(n)) throw new RangeError(`not a mutation id: ${n}`);
  return n;
}

/**
 * The last mutation id handled for a client id, 0 while there is none. A union with the literal and
 * not a brand of its own: it is a mutation id as soon as it is not 0, with no conversion between the
 * two, and no other number (a {@link Version}, a count) can take its place.
 */
export type LastMutationId = MutationId | 0;

/** Whether a value is a {@link LastMutationId}: 0 or a mutation id. */
export function isLastMutationId(value: unknown): value is LastMutationId {
  return value === 0 || isMutationId(value);
}

/** A {@link LastMutationId} from a number, see {@link isLastMutationId}. Throws a RangeError otherwise. */
export function asLastMutationId(n: number): LastMutationId {
  if (!isLastMutationId(n)) throw new RangeError(`not a last mutation id: ${n}`);
  return n;
}

/**
 * The id of a client installation: a UUID in lower case, the form `crypto.randomUUID` and
 * PostgreSQL write. A UUID in another case is the same id (RFC 9562, section 4), so whoever takes
 * one from outside lowers it first. Branded so that no other string can take its place.
 */
export type ClientId = string & { readonly __brand: 'ClientId' };

const LOWER_CASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * An RFC 9562 UUID (version 1 to 8, variant 10xx) in lower case, the form `crypto.randomUUID` makes.
 * The ids of rows (tickets, parts, sites) take this form only: they are also compared as text (a
 * part's `ticketId`, the client's row keys), so one spelling must name one row.
 */
const RFC_9562_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Whether a value is a UUID in lower case, of any version (the form PostgreSQL prints a `uuid` in). */
export function isLowerCaseUuid(value: unknown): value is string {
  return typeof value === 'string' && LOWER_CASE_UUID.test(value);
}

/** Whether a value is the id of a row: see {@link RFC_9562_UUID}. */
export function isRowId(value: unknown): value is string {
  return typeof value === 'string' && RFC_9562_UUID.test(value);
}

/** Whether a value is a client id, see {@link ClientId}. */
export function isClientId(value: unknown): value is ClientId {
  return isLowerCaseUuid(value);
}

/** A client id from a string, see {@link isClientId}. Throws a RangeError otherwise. */
export function asClientId(value: string): ClientId {
  if (!isClientId(value)) throw new RangeError(`not a client id (a UUID in lower case): ${value}`);
  return value;
}

export type Row = Record<string, unknown>;

export type MutatorName =
  'ticket.create' | 'ticket.update' | 'ticket.setStatus' | 'ticket.delete' | 'ticket.move' | 'part.add' | 'part.adjust';

export interface Mutation {
  /** Strictly increasing per client, starting at 1. */
  id: MutationId;
  name: MutatorName;
  args: Record<string, unknown>;
}

/**
 * Why the server refused a mutation. Every code but `INTERNAL` describes the mutation or the data it
 * met; `INTERNAL` means the server could not run it (a defect, not a retryable condition), and says
 * nothing more. A rejected mutation is final: the client drops it from its queue and shows it.
 */
export const REJECTION_CODES = [
  'BAD_ARGS',
  'NOT_FOUND',
  'FORBIDDEN',
  'ID_CONFLICT',
  'STATUS_CONFLICT',
  'INVALID_TRANSITION',
  'NEGATIVE_QUANTITY',
  'QUANTITY_TOO_LARGE',
  'FIELD_CONFLICT',
  'UNKNOWN_MUTATOR',
  'INTERNAL',
] as const;
export type RejectionCode = (typeof REJECTION_CODES)[number];

/** The facts a rejection carries for the codes that have them, so the user can act on it. */
export interface RejectionDetails {
  /** The ticket's status changed since the mutation was queued. */
  STATUS_CONFLICT: { current: TicketStatus; allowed: readonly TicketStatus[] };
  /** The state machine has no such step; `allowed` lists the steps from `from`. */
  INVALID_TRANSITION: { from: TicketStatus; to: string; allowed: readonly TicketStatus[] };
  /** The adjustment would take the stored quantity below zero. */
  NEGATIVE_QUANTITY: { quantity: number; delta: number };
  /** The adjustment would take the stored quantity above {@link MAX_PART_QUANTITY}. */
  QUANTITY_TOO_LARGE: { quantity: number; delta: number; max: number };
  /**
   * Fields the edit changes were changed by someone else since the user saw them: for each, the
   * value it has now and the one the user typed, so the user can keep either.
   */
  FIELD_CONFLICT: { fields: ReadonlyArray<{ field: EditableTicketField; current: string; yours: string }> };
}

/** The ticket fields `ticket.update` edits. */
export type EditableTicketField = 'title' | 'description';

/**
 * The message of a rejection whose own message and details could show rows of a site the user no
 * longer has access to (task 3.3.4): the server answers copies of it so, and the client puts it in
 * place of the kept reason once the site is revoked. The code stays: it is the outcome of the
 * user's own mutation.
 */
export const WITHHELD_REJECTION_MESSAGE =
  'This change was rejected; the reason is not shown because you no longer have access to its site';

/**
 * The message of a rejection whose reason the server no longer keeps: a copy of the mutation arrived
 * after `MUTATION_RESULT_RETENTION_SECONDS`, when only the outcome and its code are kept. The code
 * stays: the mutation was rejected, and the user learns that much however late the copy comes.
 */
export const EXPIRED_REJECTION_MESSAGE = 'This change was rejected; its reason is no longer kept on the server';

/** A site the user can access, with its name (`GET /me`). */
export interface SiteInfo {
  id: string;
  name: string;
}

/** Who a token signs in, and the sites they can access now, ordered by name (`GET /me`). */
export interface Profile {
  id: string;
  role: 'admin' | 'technician';
  sites: readonly SiteInfo[];
}

export interface Rejection {
  code: RejectionCode;
  /** For people; not for parsing. */
  message: string;
  /** Present for the codes in {@link RejectionDetails}. */
  details?: RejectionDetails[keyof RejectionDetails];
}

export type MutationResult =
  /**
   * `version` is the change-log version of the mutation's last change: a client has the mutation's
   * effect once its cursor reaches it. Absent when the mutation changed nothing.
   */
  | { id: MutationId; status: 'applied'; version?: Version }
  /**
   * The server had this mutation id already, so it applied nothing now; `version` as for `applied`
   * (absent too when the original result has expired, see the change-log retention).
   */
  | { id: MutationId; status: 'duplicate'; version?: Version }
  | ({ id: MutationId; status: 'rejected' } & Rejection);

/**
 * The most bytes (UTF-8 JSON) one push body may have. The client splits its queue into bodies of at
 * most this size and refuses a single mutation that would not fit; the server accepts at least this
 * much (its JSON body limit can only be configured higher).
 */
export const MAX_PUSH_BODY_BYTES = 1_048_576;

/** The most mutations one push may carry. */
export const MAX_PUSH_MUTATIONS = 100;

/**
 * The largest quantity of a part, the most a part is added with and the most an adjustment may
 * take it to: no ticket uses more of one part, and a quantity the client sends is checked like any
 * other value.
 */
export const MAX_PART_QUANTITY = 1000;

/** The longest ticket title the server stores (UTF-16 units, as `String.length` counts). */
export const MAX_TITLE_LENGTH = 200;
/** The longest ticket description the server stores; a longer one is cut to this length. */
export const MAX_DESCRIPTION_LENGTH = 5000;
/** The longest part name the server stores. */
export const MAX_PART_NAME_LENGTH = 100;

export interface PushRequest {
  clientId: ClientId;
  mutations: Mutation[];
}

/** A mutation as the server receives it: any name may arrive, unknown ones are rejected. */
export interface ReceivedMutation {
  id: MutationId;
  name: string;
  args: Record<string, unknown>;
}

export interface PushResponse {
  results: MutationResult[];
  lastMutationId: LastMutationId;
}

export interface Change {
  version: Version;
  entity: EntityName;
  id: string;
  siteId: string;
  op: 'put' | 'del';
  data: Row | null;
}

export interface PullResponse {
  changes: Change[];
  nextCursor: Version;
  hasMore: boolean;
  lastMutationId: LastMutationId;
  /**
   * The head of the log in the database snapshot this page was read from; `lastMutationId` comes from
   * the same snapshot. Every change up to it is on this page or a later one. A client that keeps
   * pulling until its cursor reaches the head of its first page ends after a bounded number of pages,
   * however fast others write.
   */
  head: Version;
  /**
   * The sites the user can access, from the same database snapshot as the page (sorted). The page
   * holds changes of these sites only. A client drops the rows of every site it holds that is not
   * listed (access revoked), and loads a site that is listed but that it does not hold (access
   * granted) with a snapshot of that site.
   */
  sites: string[];
}

/** Most sites one snapshot request may name (`SnapshotRequest.sites`); more is a full reload. */
export const MAX_SNAPSHOT_SITES = 100;

/** A live row of a snapshot. */
export interface SnapshotRow {
  entity: EntityName;
  id: string;
  siteId: string;
  data: Row;
}

/** Where a snapshot page ends; the next page starts after it (rows are ordered by site, entity, id). */
export interface SnapshotKey {
  siteId: string;
  entity: EntityName;
  id: string;
}

/**
 * One page of a snapshot: live rows of the user's sites in key order. `watermark` is the head of the
 * change log when the snapshot started; every page of one snapshot carries it, and after the last
 * page (`next` null) the client pulls the log from it, which makes the rows it read consistent.
 */
export interface SnapshotPage {
  watermark: Version;
  /**
   * The head of the log when this page was read: no row of the page holds a change after it. Once the
   * client has pulled the log from the watermark up to the highest head of the pages, the rows and the
   * log form one state of the server, even while writes go on (the point of consistency).
   */
  head: Version;
  rows: SnapshotRow[];
  next: SnapshotKey | null;
  /** The sites the user can access when this page was read, as in {@link PullResponse.sites}. */
  sites: string[];
}

/** A snapshot page to read: the first one (no watermark), or the one after `after`. */
export interface SnapshotRequest {
  watermark?: Version;
  after?: SnapshotKey;
  limit?: number;
  /**
   * Only rows of these sites (at most {@link MAX_SNAPSHOT_SITES}): a client loads a site it was
   * granted without reloading the others. Every page of one snapshot names the same sites.
   */
  sites?: readonly string[];
}

export type TicketStatus = 'open' | 'in_progress' | 'done' | 'cancelled';

/**
 * The request header that names the version of the sync protocol a client speaks. The server
 * accepts a range of versions; a client below it (or one that sends no version, as clients before
 * versioning did) is told to update (`CLIENT_UPDATE_REQUIRED`), one above it waits for the server
 * to be updated (`SERVER_UPDATE_REQUIRED`).
 */
export const PROTOCOL_HEADER = 'FieldSync-Protocol';

/**
 * The version of the sync protocol this code speaks: the mutation and result formats, the pull,
 * snapshot and stream answers. It changes when one side could no longer understand the other.
 *
 * 2: partial replication. Pull and snapshot answers list the user's sites, which the client must
 * act on (drop the rows of a site no longer listed, load a new one with `?sites=`), and
 * `ticket.move`. A version 1 client would keep the rows of a site whose access was revoked, so it
 * is told to update.
 */
export const PROTOCOL_VERSION = 2;
