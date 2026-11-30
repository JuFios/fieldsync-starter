import type { StoredRow } from '@fieldsync/sim';

/**
 * What the load run's main thread and its client threads (`clients.ts`) say to each other. The main
 * thread owns the database, the servers and the plan of failures; each client thread owns a share of
 * the simulated clients and acts for them. Every command is answered once, by its `id`.
 */

/** One simulated client: its user, and the instances that serve its stream and its other requests. */
export interface ClientSetup {
  index: number;
  user: number;
  streamTo: 'a' | 'b';
  writeTo: 'a' | 'b';
}

/** Given to a client thread when it starts (`workerData`). */
export interface ThreadSetup {
  seed: number;
  meanPauseMs: number;
  servers: { a: string; b: string };
  users: Array<{ token: string; sites: string[] }>;
  clients: ClientSetup[];
}

export type Command =
  /** Start acting for every client. */
  | { type: 'start' }
  /** Take one client offline for `ms`. */
  | { type: 'offline'; index: number; ms: number }
  /** Stop acting, wait for the actions in flight, and bring every client back online. */
  | { type: 'stop' }
  /** Sync every client once. */
  | { type: 'sync' }
  /** Count the clients that do not hold exactly `rows` of their user's sites, or have a queue. */
  | { type: 'check'; rows: StoredRow[] }
  /** Hand over what was recorded, and dispose of every client. */
  | { type: 'finish' };

export type Request = Command & { id: number };

/** How busy a client thread was while its clients acted. */
export interface ThreadLoad {
  /** Share of the time the thread's event loop was busy, 0 to 1 (Node.js `eventLoopUtilization`). */
  utilization: number;
  eventLoopDelayMs: { p50: number; p95: number; p99: number; max: number };
}

export interface Recorded {
  /** Every ticket title a client wrote, with its writer and when it was written (ms since the epoch). */
  markers: Array<{ title: string; writer: number; at: number }>;
  /** When a client first held a title another client wrote. */
  seen: Array<{ title: string; reader: number; at: number }>;
  /** When each client was offline: from going offline until back online (`to` absent: still offline). */
  offline: Array<{ index: number; from: number; to?: number }>;
  /** Statuses of the clients' requests, and the 5xx answers and failed connections among them. */
  statuses: Record<string, number>;
  failures: Array<{ at: number; kind: 'server' | 'network' }>;
  /** Mutations the clients queued. */
  mutations: number;
}

export type Answer<C extends Command['type']> = C extends 'stop'
  ? ThreadLoad
  : C extends 'check'
    ? number
    : C extends 'finish'
      ? Recorded
      : null;

export type Reply = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: string };

/** The writer of a title the clients write: `load-<writer>-<n>`, unique per run. */
export function markerTitle(writer: number, n: number): string {
  return `load-${writer}-${n}`;
}

export function writerOf(title: unknown): number | undefined {
  if (typeof title !== 'string') return undefined;
  const match = /^load-(\d+)-\d+$/.exec(title);
  return match ? Number(match[1]) : undefined;
}

/** A small seeded PRNG (mulberry32): the plan of a run follows from its seed. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
