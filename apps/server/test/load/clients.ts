import { randomUUID } from 'node:crypto';
import { setMaxListeners } from 'node:events';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { compareWithServer } from '@fieldsync/sim';
import {
  ALLOWED_TRANSITIONS,
  asClientId,
  HttpTransport,
  MemoryStorage,
  SyncClient,
  type MutatorName,
  type TicketStatus,
} from '@fieldsync/sync-core';
import {
  markerTitle,
  prng,
  writerOf,
  type Answer,
  type Command,
  type Recorded,
  type Reply,
  type Request,
  type ThreadLoad,
  type ThreadSetup,
} from './protocol';

/**
 * A client thread of the load run (see `run.ts`): real SyncClients over HTTP and SSE for its share of
 * the simulated clients, acting as users of the web app would. It records what it saw with the time
 * it saw it; the main thread puts the records of every thread together.
 */

interface LoadClient {
  index: number;
  user: number;
  client: SyncClient;
  online: boolean;
  abort: AbortController;
  random: () => number;
  /** Titles of other clients this client holds or held. */
  seen: Set<string>;
}

const port = parentPort;
if (!port) throw new Error('clients.ts runs as a worker thread of the load run');
const setup = workerData as ThreadSetup;

const recorded: Recorded = { markers: [], seen: [], offline: [], statuses: {}, failures: [], mutations: 0 };
let markerSeq = 0;
const openOffline = new Map<number, { index: number; from: number; to?: number }>();

const clients: LoadClient[] = setup.clients.map(({ index, user, streamTo, writeTo }) => {
  const owner = setup.users[user];
  if (!owner) throw new Error(`no user ${user} for client ${index}`);
  const entry: LoadClient = {
    index,
    user,
    client: undefined as unknown as SyncClient,
    online: true,
    abort: new AbortController(),
    random: prng(setup.seed * 1_000_003 + index),
    seen: new Set(),
  };
  const fetchThrough: typeof fetch = async (input, init) => {
    if (!entry.online) throw new TypeError('fetch failed: the client is offline');
    // HttpTransport passes the URL as a string.
    const path = (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).replace(
      'http://load.invalid',
      '',
    );
    const target = setup.servers[path.startsWith('/sync/stream') ? streamTo : writeTo];
    const signal = init?.signal ? AbortSignal.any([init.signal, entry.abort.signal]) : entry.abort.signal;
    try {
      const res = await fetch(`${target}${path}`, { ...init, signal });
      recorded.statuses[res.status] = (recorded.statuses[res.status] ?? 0) + 1;
      if (res.status >= 500) recorded.failures.push({ at: Date.now(), kind: 'server' });
      return res;
    } catch (err) {
      if (entry.online && !signal.aborted) recorded.failures.push({ at: Date.now(), kind: 'network' });
      throw err;
    }
  };
  entry.client = new SyncClient({
    clientId: asClientId(randomUUID()),
    transport: new HttpTransport('http://load.invalid', owner.token, fetchThrough),
    storage: new MemoryStorage(),
    live: true,
  });
  // Every ticket title a client writes is unique: the first time another client holds it is the
  // moment the change was delivered to it.
  entry.client.subscribe(() => {
    const now = Date.now();
    for (const row of entry.client.rows('ticket')) {
      const writer = writerOf(row.title);
      if (writer === undefined || writer === index || entry.seen.has(row.title as string)) continue;
      entry.seen.add(row.title as string);
      recorded.seen.push({ title: row.title as string, reader: index, at: now });
    }
  });
  return entry;
});
const byIndex = new Map(clients.map((c) => [c.index, c]));

function newMarker(writer: number): string {
  const title = markerTitle(writer, (markerSeq += 1));
  recorded.markers.push({ title, writer, at: Date.now() });
  return title;
}

/** One action of a client, as a user of the web app would take it, on the rows it holds. */
async function act(c: LoadClient): Promise<void> {
  const owner = setup.users[c.user];
  if (!owner) return;
  const tickets = c.client.rows('ticket');
  const parts = c.client.rows('part');
  const pick = <T>(list: readonly T[]): T | undefined => list[Math.floor(c.random() * list.length)];
  const ticket = pick(tickets);
  const r = c.random();
  let name: MutatorName;
  let args: Record<string, unknown>;
  if (ticket === undefined || r < 0.25) {
    name = 'ticket.create';
    const site = pick(owner.sites) ?? '';
    args = { id: randomUUID(), siteId: site, title: newMarker(c.index), description: '' };
  } else if (r < 0.5) {
    name = 'ticket.update';
    args = { id: ticket.id, siteId: ticket.siteId, title: newMarker(c.index) };
  } else if (r < 0.6) {
    name = 'ticket.update';
    args = { id: ticket.id, siteId: ticket.siteId, description: `Note ${Math.floor(c.random() * 1e6)}` };
  } else if (r < 0.72) {
    const from = ticket.status as TicketStatus;
    const to = pick(ALLOWED_TRANSITIONS[from] ?? []);
    if (to === undefined) return;
    name = 'ticket.setStatus';
    args = { id: ticket.id, siteId: ticket.siteId, from, to };
  } else if (r < 0.84) {
    name = 'part.add';
    args = {
      id: randomUUID(),
      ticketId: ticket.id,
      siteId: ticket.siteId,
      name: 'Filter',
      quantity: 1 + Math.floor(c.random() * 5),
    };
  } else if (r < 0.95) {
    const part = pick(parts);
    if (part === undefined) return;
    name = 'part.adjust';
    args = { id: part.id, siteId: part.siteId, delta: c.random() < 0.6 ? -1 : 2 };
  } else if (r < 0.98 && owner.sites.length > 1) {
    name = 'ticket.move';
    args = { id: ticket.id, siteId: ticket.siteId, toSiteId: owner.sites.find((s) => s !== ticket.siteId) };
  } else {
    name = 'ticket.delete';
    args = { id: ticket.id, siteId: ticket.siteId };
  }
  recorded.mutations += 1;
  await c.client.mutate(name, args);
}

function reconnect(c: LoadClient): void {
  c.online = true;
  c.abort = new AbortController();
  const period = openOffline.get(c.index);
  if (period) {
    period.to = Date.now();
    openOffline.delete(c.index);
  }
  // As the browser's `online` event does.
  void c.client.sync();
}

let acting = false;
// Ends every pause at once when the actions stop, so the run lasts as long as asked.
const stopActing = new AbortController();
// Every client's pause waits on it at once.
setMaxListeners(clients.length + 10, stopActing.signal);
let loops: Array<Promise<void>> = [];
const loopDelay = monitorEventLoopDelay({ resolution: 10 });
let utilizationAtStart = performance.eventLoopUtilization();

function start(): null {
  acting = true;
  loopDelay.enable();
  utilizationAtStart = performance.eventLoopUtilization();
  loops = clients.map(async (c) => {
    while (acting) {
      const paused = await sleep(-Math.log(1 - c.random()) * setup.meanPauseMs, true, {
        signal: stopActing.signal,
      }).catch(() => false);
      if (!paused || !acting) break;
      await act(c).catch(() => undefined);
    }
  });
  return null;
}

function offline(index: number, ms: number): null {
  const c = byIndex.get(index);
  if (!c) throw new Error(`client ${index} is not on this thread`);
  if (!acting || !c.online) return null;
  c.online = false;
  c.abort.abort();
  const period = { index, from: Date.now() };
  recorded.offline.push(period);
  openOffline.set(index, period);
  setTimeout(() => {
    if (!c.online) reconnect(c);
  }, ms).unref();
  return null;
}

async function stop(): Promise<ThreadLoad> {
  acting = false;
  stopActing.abort();
  await Promise.all(loops);
  loopDelay.disable();
  const utilization = performance.eventLoopUtilization(utilizationAtStart).utilization;
  const nsToMs = (ns: number) => Math.round(ns / 1e6);
  for (const c of clients) if (!c.online) reconnect(c);
  return {
    utilization,
    eventLoopDelayMs: {
      p50: nsToMs(loopDelay.percentile(50)),
      p95: nsToMs(loopDelay.percentile(95)),
      p99: nsToMs(loopDelay.percentile(99)),
      max: nsToMs(loopDelay.max),
    },
  };
}

async function sync(): Promise<null> {
  await Promise.all(clients.map((c) => c.client.sync()));
  return null;
}

function check(rows: Extract<Command, { type: 'check' }>['rows']): number {
  return clients.filter((c) => {
    const owner = setup.users[c.user];
    return (
      c.client.pendingCount > 0 || compareWithServer(rows, new Set(owner?.sites ?? []), c.client.view()) !== undefined
    );
  }).length;
}

function finish(): Recorded {
  for (const c of clients) c.client.dispose();
  return recorded;
}

async function handle(command: Command): Promise<Answer<Command['type']>> {
  switch (command.type) {
    case 'start':
      return start();
    case 'offline':
      return offline(command.index, command.ms);
    case 'stop':
      return stop();
    case 'sync':
      return sync();
    case 'check':
      return check(command.rows);
    case 'finish':
      return finish();
  }
}

port.on('message', (request: Request) => {
  handle(request).then(
    (value) => port.postMessage({ id: request.id, ok: true, value } satisfies Reply),
    (err: unknown) =>
      port.postMessage({
        id: request.id,
        ok: false,
        error: err instanceof Error ? (err.stack ?? err.message) : String(err),
      } satisfies Reply),
  );
});
