import { DEFAULT_REQUEST_TIMEOUT_MS, type RejectionCode } from '@fieldsync/sync-core';
import type { LinkState, RequestFault, ResponseFault } from './network';
import { SIM_RETENTION_MS, type Role } from './types';

/** What a simulated user does; the generator turns a kind into a concrete mutation. */
export const ACTION_KINDS = [
  'create-ticket',
  'edit-ticket',
  'change-status',
  'delete-ticket',
  'add-part',
  'increase-part',
  'adjust-part',
  /** A ticket and its parts to another site of the user (`ticket.move`); a user of one site creates instead. */
  'move-ticket',
] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

/** What a command of the fault phase does (see `StepCommand`). */
export const STEP_KINDS = [
  'act',
  'sync',
  'deliver',
  'respond',
  'redeliver',
  'tick',
  'link',
  'compact',
  'away',
  'reload',
  'tab',
  'poke',
  'drop-stream',
  'revoke',
  'grant',
] as const;
export type StepKind = (typeof STEP_KINDS)[number];

/**
 * Classes of violation. A violation's signature says which defect it shows; profiles list the
 * signatures of known defects owned by later changes, which are tolerated (see {@link KNOWN_SIGNATURES}).
 */
export const SIGNATURES = [
  /** A client's queue never drained because the server answered 500 to a mutation it rejected. */
  'rejected-mutation-500',
  /** The server rejected a mutation with a code none of the profile's actions can cause. */
  'unexpected-rejection',
  /** A client waits forever on a request that never completes (the original client had no request timeout). */
  'stuck-request',
  /** A client never drained its queue for another reason. */
  'livelock',
  /** A client holds rows of a site its user cannot access. */
  'foreign-site-rows',
  /**
   * A pull or snapshot answer held data of a site the user could not access when the server answered,
   * or did not list exactly the sites the user could access then.
   */
  'foreign-site-answer',
  /** A client's rows differ from the server's rows within the sites its user can access. */
  'divergence',
  /** The client code threw where it must not (for example while computing its view). */
  'client-error',
  /** A ticket field does not hold the value of the last applied mutation that wrote it. */
  'lost-edit',
  /** A client dropped a queued mutation that the server never handled. */
  'lost-mutation',
  /** A part's quantity is not its added quantity plus every applied adjustment, each counted once. */
  'wrong-quantity',
  /** A mutation the server rejected is not among its client's rejections, or a client keeps one the server never made. */
  'lost-rejection',
] as const;
export type Signature = (typeof SIGNATURES)[number];

export interface KnownSignature {
  /** Found-issues id of the defect the signature shows. */
  defect: string;
  /** Area slug of the change that fixes it, as in known-defect tests. */
  owner: string;
  reason: string;
}

/** Signatures of known defects that later changes fix. Everything else is a failure. */
export const KNOWN_SIGNATURES: Partial<Record<Signature, KnownSignature>> = {};

export interface UserSpec {
  role: Role;
  /** Indexes into the profile's sites; ignored for admins. */
  sites: readonly number[];
}

export interface ClientSpec {
  /** Index into the profile's users; two clients of one user are two devices. */
  user: number;
  /** How far this client's clock is off, in ms (positive: ahead). */
  skewMs: number;
}

export interface Profile {
  name: string;
  description: string;
  sites: number;
  users: readonly UserSpec[];
  clients: readonly ClientSpec[];
  /** Most commands fast-check generates for the fault phase of one run. */
  maxCommands: number;
  /** Steps the system gets after the network heals to drain every queue; more is a livelock. */
  healSteps: number;
  /** The weights below are fast-check `oneof` weights, so they are integers. */
  stepWeights: Readonly<Record<StepKind, number>>;
  actionWeights: Readonly<Record<ActionKind, number>>;
  requestFaults: Readonly<Record<RequestFault, number>>;
  responseFaults: Readonly<Record<ResponseFault, number>>;
  /** Link state a `link` step switches to. */
  linkStates: Readonly<Record<LinkState, number>>;
  /** Users sometimes type text the server must reject (empty, too long, unstorable characters). */
  invalidText: boolean;
  /** Longest time a `tick` step lets pass, in ms (a client first retries within a second, then backs off). */
  maxTickMs: number;
  /**
   * How long an `away` step keeps a client away, in ms of virtual time: longer than the server's
   * change-log retention ({@link SIM_RETENTION_MS}), so a `compact` step after it leaves the
   * client's cursor behind the floor and the client has to be reset.
   */
  awayMs: number;
  /**
   * How long a client waits for an answer before it gives up on the request (its request timeout).
   * A request that hangs (the `hang` fault) ends after it like a lost one.
   */
  requestTimeoutMs: number;
  /** Known-defect signatures this profile may produce (see {@link KNOWN_SIGNATURES}). */
  allowed: readonly Signature[];
  /**
   * Rejection codes the profile's actions can legitimately cause. Any other code, `INTERNAL` above
   * all, means the client and the server disagree about a mutation the user was allowed to make.
   */
  rejectionCodes: readonly RejectionCode[];
  /**
   * Lower bounds on the average per seed of run statistics (see `RunStats`), so a profile cannot
   * quietly stop exercising what it is meant to. Lowering one needs a reason in the README.
   */
  minimumPerSeed: Readonly<Record<string, number>>;
  /**
   * Server instances on the one database (default 1). With two, requests and GC runs alternate
   * between them: no instance may hold state the other one needs (task 3.3.8, fan-out).
   */
  instances?: 1 | 2;
}

/** Concurrent edits of one field: the later one is rejected with the current value (3.3.5). */
const SAME_FIELD_EDITS: readonly RejectionCode[] = ['FIELD_CONFLICT'];

const NO_ACTIONS: Record<ActionKind, number> = {
  'create-ticket': 0,
  'edit-ticket': 0,
  'change-status': 0,
  'delete-ticket': 0,
  'add-part': 0,
  'increase-part': 0,
  'adjust-part': 0,
  'move-ticket': 0,
};

/** Every network fault, each common enough to occur several times per seed. */
const ALL_REQUEST_FAULTS = {
  none: 20,
  'drop-request': 4,
  duplicate: 3,
  'hold-copy': 3,
  hang: 0,
  'cut-request': 2,
} as const;
const ALL_RESPONSE_FAULTS = { none: 10, 'drop-response': 2, 'bad-gateway': 1, truncate: 1 } as const;
const ALL_LINK_STATES = { up: 3, down: 2, 'responses-lost': 1 } as const;
const STEPS = {
  act: 60,
  sync: 15,
  deliver: 60,
  respond: 60,
  redeliver: 10,
  tick: 15,
  link: 8,
  compact: 4,
  away: 3,
  reload: 2,
  tab: 2,
  poke: 5,
  'drop-stream': 2,
  // Changes of access: only in the profiles that are about them.
  revoke: 0,
  grant: 0,
} as const;

/**
 * Writes to a row another client wrote last, per seed. A client that starts (every client, at the
 * start of a run) reads a snapshot and then the log, one exchange more than a pull, before it sees
 * the other clients' rows, so fewer of its first writes land on them; `compact` and `away` steps
 * take a share of the commands too, and since the offline-client change every stream that opens and
 * every poke queues a pull, so the network carries more exchanges and views are older when users act
 * (README, Simulation).
 */
const CONTENTION = 0.4;
/** Users of different sites see fewer of each other's tickets, so fewer rows have several writers. */
const CONTENTION_MULTI_SITE = 0.2;
/** Statistics every profile must keep up: each fault happens, clients contend for the same rows. */
/**
 * The log lifecycle in every profile: the server compacts its log, a client is away longer than the
 * retention, and a client is reset (410) and reloads from a snapshot.
 */
const LIFECYCLE_MINIMUM = { compactions: 0.8, away: 0.5, resets: 0.1 } as const;
/** The offline client in every profile: pages reload, a second tab opens or closes, the stream pokes and drops. */
const CLIENT_MINIMUM = { reloads: 0.3, tabs: 0.3, pokes: 0.6, streamDrops: 0.15 } as const;
const NETWORK_MINIMUM = {
  'requestFault:drop-request': 1,
  'requestFault:duplicate': 0.7,
  'requestFault:hold-copy': 0.7,
  'requestFault:cut-request': 0.4,
  redelivered: 0.5,
  'responseFault:drop-response': 1,
  'responseFault:bad-gateway': 0.4,
  'responseFault:truncate': 0.4,
  'link:down': 0.5,
  'link:responses-lost': 0.2,
  timersFired: 1,
} as const;

/**
 * One site, three technicians on four devices (one technician has two), all network faults except
 * hung requests, and only actions the server can never reject: creates, edits of any visible ticket
 * (so clients contend for the same rows), new parts and positive adjustments. Must converge on
 * every seed.
 */
const baseline: Profile = {
  name: 'baseline',
  description: 'one site, every network fault, no action the server can reject; must converge',
  sites: 1,
  users: [
    { role: 'technician', sites: [0] },
    { role: 'technician', sites: [0] },
    { role: 'technician', sites: [0] },
  ],
  clients: [
    { user: 0, skewMs: 0 },
    { user: 1, skewMs: 90_000 },
    { user: 2, skewMs: -45_000 },
    { user: 0, skewMs: 3_000 },
  ],
  maxCommands: 180,
  healSteps: 400,
  stepWeights: STEPS,
  actionWeights: { ...NO_ACTIONS, 'create-ticket': 2, 'edit-ticket': 6, 'add-part': 2, 'increase-part': 2 },
  requestFaults: ALL_REQUEST_FAULTS,
  responseFaults: ALL_RESPONSE_FAULTS,
  linkStates: ALL_LINK_STATES,
  invalidText: false,
  maxTickMs: 8_000,
  awayMs: 2 * SIM_RETENTION_MS,
  requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
  allowed: [],
  // Creates, edits and parts of existing tickets: the server applies every one, except an edit of a
  // field another client changed since the user saw it.
  rejectionCodes: SAME_FIELD_EDITS,
  minimumPerSeed: {
    ...NETWORK_MINIMUM,
    ...LIFECYCLE_MINIMUM,
    ...CLIENT_MINIMUM,
    crossClientWrites: CONTENTION,
    'action:edit-ticket': 6,
  },
};

/**
 * What the rejectable actions cause: status races (`STATUS_CONFLICT`), statuses an outdated screen
 * offers (`INVALID_TRANSITION`), edits and parts of deleted tickets (`NOT_FOUND`), adjustments near
 * zero (`NEGATIVE_QUANTITY`) and text the server must refuse (`BAD_ARGS`).
 */
const REJECTABLE: readonly RejectionCode[] = [
  'STATUS_CONFLICT',
  'INVALID_TRANSITION',
  'NOT_FOUND',
  'NEGATIVE_QUANTITY',
  'BAD_ARGS',
  'FIELD_CONFLICT',
];

/** Baseline plus every action that can be rejected: status races, deletes against edits, adjustments near zero. */
const rejections: Profile = {
  ...baseline,
  name: 'rejections',
  description: 'one site, every network fault, every action including ones the server rejects',
  actionWeights: {
    'create-ticket': 4,
    'edit-ticket': 6,
    'change-status': 8,
    'delete-ticket': 3,
    'add-part': 4,
    'increase-part': 2,
    'adjust-part': 6,
    'move-ticket': 0,
  },
  invalidText: true,
  allowed: [],
  rejectionCodes: REJECTABLE,
  minimumPerSeed: {
    ...NETWORK_MINIMUM,
    ...LIFECYCLE_MINIMUM,
    ...CLIENT_MINIMUM,
    crossClientWrites: CONTENTION,
    serverRejections: 1,
    'action:change-status': 3,
  },
};

/** Two sites, technicians of one site each, a technician of both and an admin; no rejectable actions. */
const multiSite: Profile = {
  ...baseline,
  name: 'multi-site',
  description: 'two sites, users with different access, every network fault, no rejectable action',
  sites: 2,
  users: [
    { role: 'technician', sites: [0] },
    { role: 'technician', sites: [1] },
    { role: 'technician', sites: [0, 1] },
    { role: 'admin', sites: [] },
  ],
  clients: [
    { user: 0, skewMs: 0 },
    { user: 1, skewMs: -20_000 },
    { user: 2, skewMs: 60_000 },
    { user: 3, skewMs: 1_000 },
  ],
  allowed: [],
  rejectionCodes: SAME_FIELD_EDITS,
  minimumPerSeed: {
    ...NETWORK_MINIMUM,
    ...LIFECYCLE_MINIMUM,
    ...CLIENT_MINIMUM,
    crossClientWrites: CONTENTION_MULTI_SITE,
    'action:edit-ticket': 6,
  },
};

/**
 * What a change of access does to rows the clients hold and to the mutations they queue: a revoked
 * site's rows must leave the client and its queued writes be refused, a granted site's rows must
 * arrive whole, a moved ticket must leave the old site and reach the new one, with its parts.
 */
const ACCESS_CHANGES: readonly RejectionCode[] = [
  // A ticket or part of a site the user no longer accesses (revoked, or the ticket moved away) reads as missing.
  'NOT_FOUND',
  // A ticket created in, or moved to, a site the user no longer accesses.
  'FORBIDDEN',
];

/**
 * Multi-site plus changes of access, the one new variable on top of it: an administrator revokes and
 * grants sites of technicians while their clients are online, offline or away, and technicians of
 * several sites move tickets between them. Three sites, so a grant can bring a site that no client
 * of the user held; a second device of the technician of two sites, so a revocation meets two
 * clients of one user at different points of their sync.
 */
const access: Profile = {
  ...multiSite,
  name: 'access',
  description: 'three sites, access revoked and granted, tickets moved between sites, every network fault',
  sites: 3,
  clients: [...multiSite.clients, { user: 2, skewMs: -5_000 }],
  stepWeights: { ...STEPS, revoke: 6, grant: 6 },
  actionWeights: {
    ...NO_ACTIONS,
    'create-ticket': 4,
    'edit-ticket': 6,
    'add-part': 3,
    'increase-part': 2,
    'move-ticket': 6,
  },
  allowed: [],
  rejectionCodes: [...SAME_FIELD_EDITS, ...ACCESS_CHANGES],
  minimumPerSeed: {
    ...NETWORK_MINIMUM,
    ...LIFECYCLE_MINIMUM,
    ...CLIENT_MINIMUM,
    crossClientWrites: CONTENTION_MULTI_SITE,
    revokes: 1,
    grants: 1,
    moves: 1,
  },
};

/** Everything at once: hung requests, every action, changes of access. */
const full: Profile = {
  ...multiSite,
  name: 'full',
  description: 'two sites, every network fault including hung requests, every action, changes of access',
  stepWeights: { ...STEPS, revoke: 2, grant: 2 },
  actionWeights: { ...rejections.actionWeights, 'move-ticket': 3 },
  invalidText: true,
  requestFaults: { ...ALL_REQUEST_FAULTS, hang: 1 },
  allowed: [],
  rejectionCodes: [...REJECTABLE, ...ACCESS_CHANGES],
  minimumPerSeed: {
    ...NETWORK_MINIMUM,
    ...LIFECYCLE_MINIMUM,
    ...CLIENT_MINIMUM,
    crossClientWrites: CONTENTION_MULTI_SITE,
    serverRejections: 1,
    'action:change-status': 3,
    // The only profile with hung requests: what the request timeout is for.
    'requestFault:hang': 0.2,
    revokes: 0.4,
    grants: 0.3,
    moves: 0.3,
  },
};

/** Everything at once, with every request and GC run alternating between two server instances. */
const twoInstances: Profile = {
  ...full,
  name: 'two-instances',
  description: 'the full profile, with requests and log compaction alternating between two server instances',
  instances: 2,
};

export const PROFILES = {
  baseline,
  rejections,
  'multi-site': multiSite,
  access,
  full,
  'two-instances': twoInstances,
} satisfies Record<string, Profile>;
export type ProfileName = keyof typeof PROFILES;
