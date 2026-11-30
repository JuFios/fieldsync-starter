import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setMaxListeners } from 'node:events';
import { createWriteStream, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { compareWithServer, type StoredRow } from '@fieldsync/sim';
import {
  ALLOWED_TRANSITIONS,
  asClientId,
  HttpTransport,
  MemoryStorage,
  SyncClient,
  type EntityName,
  type MutatorName,
  type Row,
  type TicketStatus,
} from '@fieldsync/sync-core';
import { Client, Pool } from 'pg';
import { counterBy, gauge, histogramQuantiles } from './prometheus';
import { migrate, ServerProcess } from './servers';

export interface LoadOptions {
  /** Simulated clients (at least 200, task 6). */
  clients: number;
  /** How long the clients act, in ms. */
  durationMs: number;
  /** Mean pause between two actions of one client, in ms. */
  meanPauseMs: number;
  /** Fixes the plan of actions and failures; ids, timings and the interleaving are real. */
  seed: number;
  /** A database server's maintenance URL: the run creates a database of its own next to it. */
  databaseUrl: string;
  /** Longest wait for every client to hold the server's state once the actions stop, in ms. */
  convergeTimeoutMs: number;
  keepDatabase: boolean;
}

const SITES = 10;
const CLIENTS_PER_USER = 5;
/** Share of clients offline at any time, and how long one stays offline. */
const OFFLINE_SHARE = 0.1;
const OFFLINE_MS = { min: 1_000, max: 10_000 } as const;
/** Time an instance stays dead after its SIGKILL before it starts again. */
const DEAD_MS = 2_000;
/** After a restart, 5xx and refused connections still count as the kill's (clients retry). */
const KILL_GRACE_MS = 5_000;

/** A small seeded PRNG (mulberry32): the plan of a run follows from its seed. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

interface Delivery {
  /** When the change was written (the writer queued it), and when the reader held it, in ms. */
  at: number;
  ms: number;
  /** The reader was online from the write to the delivery. */
  live: boolean;
  /** The writer was online from the write to the delivery too (so its push was not held back). */
  bothOnline: boolean;
}

interface LoadClient {
  index: number;
  user: number;
  client: SyncClient;
  online: boolean;
  onlineSince: number;
  abort: AbortController;
  random: () => number;
  mutations: number;
}

export interface LoadReport {
  passed: boolean;
  problems: string[];
  setup: Record<string, number | string>;
  mutationsQueued: number;
  throughputPerSecond: number;
  outcomes: Record<string, number>;
  rejectionsByCode: Record<string, number>;
  delivery: {
    endToEnd: { steady: Quantiles; live: Quantiles; all: Quantiles };
    server: { pokeDelay: Quantiles; pullDelay: Quantiles };
  };
  log: { entries: number | undefined; bytes: number | undefined };
  reloads: { resets: Record<string, number>; snapshots: number };
  failures: { offlinePeriods: number; listenerTerminated: number; instanceKilled: boolean };
  errors: { serverErrors: number; inKillWindow: number; network: number; statuses: Record<string, number> };
  convergence: { ms: number; divergent: number };
  /**
   * How busy this process was while the clients acted. Every simulated client runs on its one thread,
   * so a delivery measured end to end also waits for the others' work here: the busier the thread,
   * the more of the end-to-end figures is the harness's own queueing rather than the system's.
   */
  harness: { cpuPercentOfCore: number; eventLoopDelayMs: { p50: number; p95: number; p99: number; max: number } };
}

interface Quantiles {
  count: number;
  p50?: number | undefined;
  p95?: number | undefined;
  p99?: number | undefined;
}

function quantilesOf(values: number[]): Quantiles {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) =>
    sorted.length === 0 ? undefined : sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
  return { count: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

const secondsToMs = (q: { count: number; quantiles: Record<string, number | undefined> }): Quantiles => {
  const ms = (v: number | undefined) => (v === undefined ? undefined : Math.round(v * 1000));
  return { count: q.count, p50: ms(q.quantiles.p50), p95: ms(q.quantiles.p95), p99: ms(q.quantiles.p99) };
};

/**
 * Drops the run's database through `maintenance`, or through a connection of its own when that one is
 * lost. A failure is reported, not thrown: thrown from `finally`, it would replace the run's report.
 */
async function dropDatabase(
  maintenance: Client | undefined,
  databaseUrl: string,
  database: string,
  say: (line: string) => void,
): Promise<void> {
  const drop = `DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`;
  try {
    if (maintenance) {
      await maintenance.query(drop);
      return;
    }
    const fresh = new Client({ connectionString: databaseUrl });
    fresh.on('error', () => undefined);
    await fresh.connect();
    try {
      await fresh.query(drop);
    } finally {
      await fresh.end();
    }
  } catch (err) {
    say(`the database ${database} was not dropped: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * The load scenario (task 6): `clients` real SyncClients in this process, over HTTP and SSE, against
 * two real server processes on one Postgres database, with random disconnections, the listening
 * connections of both instances terminated by the database midway, and one instance killed with
 * SIGKILL in the middle of its pushes and started again. Afterwards every client must hold exactly
 * the server's rows of its sites (the oracle of the simulation, task 3.3.2).
 */
export async function runLoad(options: LoadOptions, say: (line: string) => void): Promise<LoadReport> {
  const random = prng(options.seed);
  const workDir = mkdtempSync(join(tmpdir(), 'fieldsync-load-'));
  const runLog = createWriteStream(join(workDir, 'migrate.log'));
  const database = `fieldsync_load_${Date.now()}_${randomBytes(3).toString('hex')}`;
  const url = new URL(options.databaseUrl);
  const maintenance = new Client({ connectionString: options.databaseUrl });
  // Connected for the whole run: a session the server ends would emit 'error' and, without a
  // listener, crash the run before its report (node-postgres, Client: events). Reported instead; the
  // database is then dropped through a new connection (see `finally`).
  let maintenanceLost = false;
  maintenance.on('error', (err) => {
    maintenanceLost = true;
    say(`the maintenance connection failed: ${err.message}`);
  });
  await maintenance.connect();
  await maintenance.query(`CREATE DATABASE "${database}"`);
  url.pathname = `/${database}`;
  const databaseUrl = url.toString();
  say(`database ${database}, logs in ${workDir}`);

  const pool = new Pool({ connectionString: databaseUrl, max: 4, application_name: 'fieldsync-load' });
  // An idle pooled connection that the server ends emits 'error' on the pool, which crashes the
  // process without a listener (node-postgres, Pool: events). `pool.end()` resolves before its
  // connections are closed, so the forced DROP DATABASE at the end can still end one: expected then,
  // reported otherwise.
  let closing = false;
  pool.on('error', (err) => {
    if (!closing) say(`a pooled database connection failed: ${err.message}`);
  });
  const servers: ServerProcess[] = [];
  const clients: LoadClient[] = [];
  // How busy this process is while the clients act (see `LoadReport.harness`); stopped in `finally`
  // too, so a run that fails leaves no monitor behind.
  const loopDelay = monitorEventLoopDelay({ resolution: 10 });
  try {
    await migrate(databaseUrl, runLog);

    // Sites, and one technician per CLIENTS_PER_USER clients with one or two sites.
    const sites = Array.from({ length: SITES }, () => randomUUID());
    for (const [i, site] of sites.entries()) {
      await pool.query(`INSERT INTO sites (id, name) VALUES ($1, $2)`, [site, `Site ${i + 1}`]);
    }
    const userCount = Math.ceil(options.clients / CLIENTS_PER_USER);
    const users: Array<{ id: string; token: string; sites: string[] }> = [];
    for (let i = 0; i < userCount; i += 1) {
      const id = randomUUID();
      const token = randomBytes(24).toString('hex');
      const own = [sites[i % SITES] ?? ''];
      if (random() < 0.3) own.push(sites[(i + 3) % SITES] ?? '');
      await pool.query(`INSERT INTO users (id, name, role, token_hash) VALUES ($1, $2, 'technician', $3)`, [
        id,
        `Technician ${i + 1}`,
        createHash('sha256').update(token, 'utf8').digest(),
      ]);
      for (const site of own) await pool.query(`INSERT INTO user_sites (user_id, site_id) VALUES ($1, $2)`, [id, site]);
      users.push({ id, token, sites: own });
    }

    const env = {
      DATABASE_URL: databaseUrl,
      SEED_DEMO: 'false',
      LOG_LEVEL: 'warn',
      // Every simulated client comes from this host's address: the per-address limit would count them
      // all as one client. The per-user limits stay as configured by default.
      THROTTLE_IP_PER_MINUTE: '1000000',
      LISTEN_HEALTHCHECK_MS: '2000',
    };
    servers.push(await ServerProcess.start('a', env, join(workDir, 'server-a.log')));
    servers.push(await ServerProcess.start('b', env, join(workDir, 'server-b.log')));
    const [a, b] = servers as [ServerProcess, ServerProcess];
    say(`servers a ${a.url}, b ${b.url}; ${options.clients} clients of ${userCount} users over ${SITES} sites`);

    // Requests the clients sent, and the 5xx and network failures among them.
    const statuses: Record<string, number> = {};
    const failuresAt: Array<{ at: number; kind: 'server' | 'network' }> = [];
    const markers = new Map<string, { at: number; writer: number; seen: Set<number> }>();
    const deliveries: Delivery[] = [];
    let markerSeq = 0;

    for (let index = 0; index < options.clients; index += 1) {
      const user = Math.floor(index / CLIENTS_PER_USER);
      // Half of the clients write through the instance that holds their stream, half through the
      // other one: every change has readers whose poke must cross instances.
      const streamTo = servers[index % 2] as ServerProcess;
      const writeTo = index % 4 < 2 ? streamTo : (servers[(index + 1) % 2] as ServerProcess);
      const entry: LoadClient = {
        index,
        user,
        client: undefined as unknown as SyncClient,
        online: true,
        onlineSince: Date.now(),
        abort: new AbortController(),
        random: prng(options.seed * 1_000_003 + index),
        mutations: 0,
      };
      const fetchThrough: typeof fetch = async (input, init) => {
        if (!entry.online) throw new TypeError('fetch failed: the client is offline');
        // HttpTransport passes the URL as a string.
        const path = (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).replace(
          'http://load.invalid',
          '',
        );
        const target = path.startsWith('/sync/stream') ? streamTo : writeTo;
        const signal = init?.signal ? AbortSignal.any([init.signal, entry.abort.signal]) : entry.abort.signal;
        try {
          const res = await fetch(`${target.url}${path}`, { ...init, signal });
          statuses[res.status] = (statuses[res.status] ?? 0) + 1;
          if (res.status >= 500) failuresAt.push({ at: Date.now(), kind: 'server' });
          return res;
        } catch (err) {
          if (entry.online && !signal.aborted) failuresAt.push({ at: Date.now(), kind: 'network' });
          throw err;
        }
      };
      const owner = users[user];
      if (!owner) throw new Error('no user for a client');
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
          const marker = typeof row.title === 'string' ? markers.get(row.title) : undefined;
          if (!marker || marker.writer === index || marker.seen.has(index)) continue;
          marker.seen.add(index);
          const live = entry.online && entry.onlineSince <= marker.at;
          const writer = clients[marker.writer];
          const writerOnline = writer !== undefined && writer.online && writer.onlineSince <= marker.at;
          deliveries.push({ at: marker.at, ms: now - marker.at, live, bothOnline: live && writerOnline });
        }
      });
      clients.push(entry);
    }

    const newMarker = (writer: number) => {
      const title = `load-${writer}-${(markerSeq += 1)}`;
      markers.set(title, { at: Date.now(), writer, seen: new Set() });
      return title;
    };

    /** One action of a client, as a user of the web app would take it, on the rows it holds. */
    const act = async (c: LoadClient): Promise<void> => {
      const owner = users[c.user];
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
      c.mutations += 1;
      await c.client.mutate(name, args);
    };

    let acting = true;
    // Ends every pause at once when the actions stop, so the run lasts as long as asked.
    const stopActing = new AbortController();
    // Every client's pause waits on it at once.
    setMaxListeners(options.clients + 10, stopActing.signal);
    const startedAt = Date.now();
    loopDelay.enable();
    const cpuAtStart = process.cpuUsage();
    const loops = clients.map(async (c) => {
      while (acting) {
        const paused = await sleep(-Math.log(1 - c.random()) * options.meanPauseMs, true, {
          signal: stopActing.signal,
        }).catch(() => false);
        if (!paused || !acting) break;
        await act(c).catch(() => undefined);
      }
    });

    // Disconnections: at any time about OFFLINE_SHARE of the clients are offline, each for 1-10 s.
    let offlinePeriods = 0;
    const meanOfflineMs = (OFFLINE_MS.min + OFFLINE_MS.max) / 2;
    const perSecond = OFFLINE_SHARE / ((1 - OFFLINE_SHARE) * (meanOfflineMs / 1000));
    const reconnect = (c: LoadClient) => {
      c.online = true;
      c.onlineSince = Date.now();
      c.abort = new AbortController();
      // As the browser's `online` event does.
      void c.client.sync();
    };
    const disconnections = (async () => {
      while (acting) {
        await sleep(1_000);
        for (const c of clients) {
          if (!acting || !c.online || random() >= perSecond) continue;
          c.online = false;
          c.abort.abort();
          offlinePeriods += 1;
          const ms = OFFLINE_MS.min + random() * (OFFLINE_MS.max - OFFLINE_MS.min);
          setTimeout(() => {
            if (!c.online) reconnect(c);
          }, ms).unref();
        }
      }
    })();

    // Midway, the database ends both instances' listening sessions; later, instance b dies in the
    // middle of its pushes and is started again.
    await sleep(options.durationMs * 0.4);
    const listenerLostAt = Date.now();
    const terminated = await pool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = 'fieldsync-server-listen'`,
    );
    say(`${terminated.rowCount} listening sessions terminated`);
    await sleep(options.durationMs * 0.2);
    const bBeforeKill = await b.metrics();
    const killedAt = Date.now();
    await b.kill();
    say('instance b killed (SIGKILL)');
    await sleep(DEAD_MS);
    await b.run();
    const restartedAt = Date.now();
    say(`instance b restarted after ${restartedAt - killedAt} ms`);
    await sleep(Math.max(0, startedAt + options.durationMs - Date.now()));

    acting = false;
    stopActing.abort();
    await Promise.all(loops);
    await disconnections;
    const actedMs = Date.now() - startedAt;
    loopDelay.disable();
    const cpu = process.cpuUsage(cpuAtStart);
    const nsToMs = (ns: number) => Math.round(ns / 1e6);
    const harness: LoadReport['harness'] = {
      cpuPercentOfCore: Math.round(((cpu.user + cpu.system) / 1000 / actedMs) * 100),
      eventLoopDelayMs: {
        p50: nsToMs(loopDelay.percentile(50)),
        p95: nsToMs(loopDelay.percentile(95)),
        p99: nsToMs(loopDelay.percentile(99)),
        max: nsToMs(loopDelay.max),
      },
    };
    for (const c of clients) if (!c.online) reconnect(c);
    say(`actions stopped after ${actedMs} ms; converging`);

    // Convergence: every client holds exactly the server's live rows of its user's sites.
    const convergeStarted = Date.now();
    let divergent = clients.length;
    while (Date.now() - convergeStarted < options.convergeTimeoutMs) {
      await Promise.all(clients.map((c) => c.client.sync()));
      const { rows } = await pool.query<{ entity: EntityName; id: string; site_id: string; data: Row }>(
        `SELECT entity, id, site_id, data FROM entities WHERE NOT deleted`,
      );
      const server: StoredRow[] = rows.map((r) => ({ entity: r.entity, id: r.id, siteId: r.site_id, data: r.data }));
      divergent = clients.filter((c) => {
        const owner = users[c.user];
        return (
          c.client.pendingCount > 0 ||
          compareWithServer(server, new Set(owner?.sites ?? []), c.client.view()) !== undefined
        );
      }).length;
      if (divergent === 0) break;
      await sleep(1_000);
    }
    const convergenceMs = Date.now() - convergeStarted;

    const texts = [await a.metrics(), bBeforeKill, await b.metrics()];
    const end = texts[0] ?? '';
    const killWindowEnd = restartedAt + KILL_GRACE_MS;
    const inKill = (at: number) => at >= killedAt && at <= killWindowEnd;
    const serverErrors = failuresAt.filter((f) => f.kind === 'server' && !inKill(f.at)).length;
    const network = failuresAt.filter((f) => f.kind === 'network' && !inKill(f.at)).length;
    const mutationsQueued = clients.reduce((sum, c) => sum + c.mutations, 0);
    const live = deliveries.filter((d) => d.live).map((d) => d.ms);
    // Steady state: writer and reader online from the write to the delivery, and neither the
    // instance's death nor the lost listening connections in between (each delays pokes by design).
    const during = (d: Delivery, from: number, to: number) => d.at <= to && d.at + d.ms >= from;
    const steady = deliveries
      .filter(
        (d) =>
          d.bothOnline &&
          !during(d, killedAt, killWindowEnd) &&
          !during(d, listenerLostAt, listenerLostAt + KILL_GRACE_MS),
      )
      .map((d) => d.ms);

    const report: LoadReport = {
      passed: false,
      problems: [],
      setup: {
        clients: options.clients,
        users: userCount,
        sites: SITES,
        instances: 2,
        seed: options.seed,
        durationMs: actedMs,
        meanPauseMs: options.meanPauseMs,
      },
      mutationsQueued,
      throughputPerSecond: Math.round((mutationsQueued / actedMs) * 1000),
      outcomes: counterBy(texts, 'fieldsync_mutations_total', 'outcome'),
      rejectionsByCode: counterBy(texts, 'fieldsync_mutations_rejected_total', 'code'),
      delivery: {
        endToEnd: {
          steady: quantilesOf(steady),
          live: quantilesOf(live),
          all: quantilesOf(deliveries.map((d) => d.ms)),
        },
        server: {
          pokeDelay: secondsToMs(histogramQuantiles(texts, 'fieldsync_poke_delay_seconds', [0.5, 0.95, 0.99])),
          pullDelay: secondsToMs(histogramQuantiles(texts, 'fieldsync_change_delivery_seconds', [0.5, 0.95, 0.99])),
        },
      },
      log: { entries: gauge(end, 'fieldsync_change_log_entries'), bytes: gauge(end, 'fieldsync_change_log_bytes') },
      reloads: {
        resets: counterBy(texts, 'fieldsync_resets_total', 'reason'),
        snapshots: counterBy(texts, 'fieldsync_snapshots_started_total').total ?? 0,
      },
      failures: { offlinePeriods, listenerTerminated: terminated.rowCount ?? 0, instanceKilled: true },
      errors: {
        serverErrors,
        inKillWindow: failuresAt.filter((f) => inKill(f.at)).length,
        network,
        statuses,
      },
      convergence: { ms: convergenceMs, divergent },
      harness,
    };
    if (divergent > 0)
      report.problems.push(`${divergent} clients did not converge within ${options.convergeTimeoutMs} ms`);
    if (serverErrors > 0) report.problems.push(`${serverErrors} answers 5xx outside the window of the killed instance`);
    if (network > 0) report.problems.push(`${network} failed connections outside the window of the killed instance`);
    if (steady.length === 0) report.problems.push('no delivery in the steady state was measured');
    // Latency is reported, not asserted: measured end to end it includes this process's own queueing
    // (see `harness`), which depends on the machine rather than on the system under test.
    report.passed = report.problems.length === 0;
    return report;
  } finally {
    loopDelay.disable();
    for (const c of clients) c.client.dispose();
    for (const server of servers) {
      await server.stop().catch(() => undefined);
      server.close();
    }
    closing = true;
    await pool.end();
    runLog.end();
    if (!options.keepDatabase)
      await dropDatabase(maintenanceLost ? undefined : maintenance, options.databaseUrl, database, say);
    await maintenance.end().catch(() => undefined);
  }
}
