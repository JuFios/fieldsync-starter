import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createWriteStream, mkdtempSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import type { StoredRow } from '@fieldsync/sim';
import type { EntityName, Row } from '@fieldsync/sync-core';
import { Client, Pool } from 'pg';
import { Fixtures } from '../support/fixtures';
import { counterBy, gauge, histogramQuantiles } from './prometheus';
import {
  prng,
  type Answer,
  type ClientSetup,
  type Command,
  type Recorded,
  type Reply,
  type ThreadLoad,
  type ThreadSetup,
} from './protocol';
import { migrate, ServerProcess } from './servers';
import { checkCrossInstanceSse } from './sse';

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
  /** Threads the clients are spread over (see {@link defaultClientThreads}). */
  threads: number;
}

/**
 * Half of the machine's cores, at least one: the servers and Postgres of the run need the rest. Each
 * thread then carries few enough clients that its own queueing stays out of the measured latency
 * (`LoadReport.harness` shows whether it did).
 */
export function defaultClientThreads(): number {
  return Math.max(1, Math.floor(availableParallelism() / 2));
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

interface Delivery {
  /** When the change was written (the writer queued it), and when the reader held it, in ms. */
  at: number;
  ms: number;
  /** The reader was online from the write to the delivery. */
  live: boolean;
  /** The writer was online from the write to the delivery too (so its push was not held back). */
  bothOnline: boolean;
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
   * How busy the client threads were while the clients acted, the busiest one's figures. A delivery
   * measured end to end also waits for the other clients' work on the reader's and the writer's
   * threads: the busier a thread, the more of the end-to-end figures is the harness's own queueing
   * rather than the system's.
   */
  harness: {
    threads: number;
    /** Share of the time the busiest thread's event loop was busy, in %. */
    busiestThreadPercent: number;
    eventLoopDelayMs: { p50: number; p95: number; p99: number; max: number };
  };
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

/** A client thread (`clients.ts`) and its commands not answered yet. */
class ClientThread {
  private readonly worker: Worker;
  private nextId = 0;
  private readonly waiting = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  private failed: Error | undefined;

  constructor(setup: ThreadSetup) {
    // The compiled thread next to this file (dist-sim/test/load, see tsconfig.sim.json).
    this.worker = new Worker(join(__dirname, 'clients.js'), { workerData: setup });
    this.worker.on('message', (reply: Reply) => {
      const waiting = this.waiting.get(reply.id);
      if (!waiting) return;
      this.waiting.delete(reply.id);
      if (reply.ok) waiting.resolve(reply.value);
      else waiting.reject(new Error(`a client thread failed: ${reply.error}`));
    });
    this.worker.on('error', (err: Error) => this.fail(err));
    this.worker.on('exit', (code) => this.fail(new Error(`a client thread exited with code ${code}`)));
  }

  send<C extends Command>(command: C): Promise<Answer<C['type']>> {
    if (this.failed) return Promise.reject(this.failed);
    const id = (this.nextId += 1);
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.worker.postMessage({ ...command, id });
    });
  }

  async terminate(): Promise<void> {
    this.failed ??= new Error('the client thread was stopped');
    await this.worker.terminate();
  }

  /** A thread that failed or ended fails every command it has not answered, and every later one. */
  private fail(err: Error): void {
    this.failed ??= err;
    for (const waiting of this.waiting.values()) waiting.reject(this.failed);
    this.waiting.clear();
  }
}

/** The records of every client thread as one. */
function merge(parts: Recorded[]): Recorded {
  const all: Recorded = { markers: [], seen: [], offline: [], statuses: {}, failures: [], mutations: 0 };
  for (const part of parts) {
    all.markers = all.markers.concat(part.markers);
    all.seen = all.seen.concat(part.seen);
    all.offline = all.offline.concat(part.offline);
    all.failures = all.failures.concat(part.failures);
    all.mutations += part.mutations;
    for (const [status, n] of Object.entries(part.statuses)) all.statuses[status] = (all.statuses[status] ?? 0) + n;
  }
  return all;
}

/**
 * Every delivery of a title to another client: from its write (the writer queued it) to the reader
 * first holding it, and whether the reader, and the writer too, were online all that time. The
 * writer and the reader may be on different threads; the times are the same clock's (`Date.now()`).
 */
function deliveriesOf(recorded: Recorded): Delivery[] {
  const markers = new Map(recorded.markers.map((m) => [m.title, m]));
  const offline = new Map<number, Array<{ from: number; to: number }>>();
  for (const period of recorded.offline) {
    const list = offline.get(period.index) ?? [];
    list.push({ from: period.from, to: period.to ?? Number.POSITIVE_INFINITY });
    offline.set(period.index, list);
  }
  const onlineThroughout = (index: number, from: number, to: number) =>
    !(offline.get(index) ?? []).some((period) => period.from <= to && period.to > from);
  const deliveries: Delivery[] = [];
  for (const seen of recorded.seen) {
    const marker = markers.get(seen.title);
    if (!marker) throw new Error(`a client held ${seen.title}, which no client wrote`);
    const live = onlineThroughout(seen.reader, marker.at, seen.at);
    deliveries.push({
      at: marker.at,
      ms: seen.at - marker.at,
      live,
      bothOnline: live && onlineThroughout(marker.writer, marker.at, seen.at),
    });
  }
  return deliveries;
}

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
 * The load scenario (task 6): `clients` real SyncClients on `threads` threads of this process, over
 * HTTP and SSE, against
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
  const threads: ClientThread[] = [];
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

    // The clients, spread over the threads one by one. Half of the clients write through the
    // instance that holds their stream, half through the other one: every change has readers whose
    // poke must cross instances.
    const threadCount = Math.max(1, Math.min(options.threads, options.clients));
    const shares: ClientSetup[][] = Array.from({ length: threadCount }, () => []);
    const threadOf: number[] = [];
    for (let index = 0; index < options.clients; index += 1) {
      const streamTo = index % 2 === 0 ? 'a' : 'b';
      const writeTo = index % 4 < 2 ? streamTo : streamTo === 'a' ? 'b' : 'a';
      threadOf[index] = index % threadCount;
      shares[index % threadCount]?.push({ index, user: Math.floor(index / CLIENTS_PER_USER), streamTo, writeTo });
    }
    for (const share of shares) {
      threads.push(
        new ClientThread({
          seed: options.seed,
          meanPauseMs: options.meanPauseMs,
          servers: { a: a.url, b: b.url },
          users: users.map(({ token, sites: own }) => ({ token, sites: own })),
          clients: share,
        }),
      );
    }
    const onAll = <C extends Command>(command: C) => Promise.all(threads.map((t) => t.send(command)));
    say(`${threadCount} client threads`);

    let acting = true;
    const startedAt = Date.now();
    const cpuAtStart = process.cpuUsage();
    await onAll({ type: 'start' });

    // Disconnections: at any time about OFFLINE_SHARE of the clients are offline, each for 1-10 s.
    // Planned here, from the run's seed; each client's thread takes it offline and back.
    const meanOfflineMs = (OFFLINE_MS.min + OFFLINE_MS.max) / 2;
    const perSecond = OFFLINE_SHARE / ((1 - OFFLINE_SHARE) * (meanOfflineMs / 1000));
    const offlineUntil = new Array<number>(options.clients).fill(0);
    const disconnections = (async () => {
      while (acting) {
        await sleep(1_000);
        for (let index = 0; index < options.clients; index += 1) {
          if (!acting || (offlineUntil[index] ?? 0) > Date.now() || random() >= perSecond) continue;
          const ms = OFFLINE_MS.min + random() * (OFFLINE_MS.max - OFFLINE_MS.min);
          offlineUntil[index] = Date.now() + ms;
          const thread = threads[threadOf[index] ?? -1];
          if (!thread) throw new Error(`client ${index} has no thread`);
          await thread.send({ type: 'offline', index, ms });
        }
      }
    })();
    // A failed client thread rejects this loop long before it is awaited below; handled now, the
    // failure reaches `await disconnections` instead of ending the process before `finally` stops
    // the servers and drops the database.
    disconnections.catch(() => undefined);

    // Check notification-driven delivery while the workers act, before a listener reconnect can
    // send an unrelated catch-up poke. Later, instance b dies in the middle of its pushes.
    const [sseProblems] = await Promise.all([
      checkCrossInstanceSse({ a: a.url, b: b.url }, new Fixtures(pool)),
      sleep(options.durationMs * 0.4),
    ]);
    if (sseProblems.length === 0) say('SSE delivered a probe across instances in both directions');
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
    await disconnections;
    // Each thread stops its clients' actions, waits for those in flight and brings its clients back
    // online.
    const loads: ThreadLoad[] = await onAll({ type: 'stop' });
    const actedMs = Date.now() - startedAt;
    const cpu = process.cpuUsage(cpuAtStart);
    const busiest = (pick: (l: ThreadLoad) => number) => Math.max(...loads.map(pick));
    const harness: LoadReport['harness'] = {
      threads: threadCount,
      busiestThreadPercent: Math.round(busiest((l) => l.utilization) * 100),
      eventLoopDelayMs: {
        p50: busiest((l) => l.eventLoopDelayMs.p50),
        p95: busiest((l) => l.eventLoopDelayMs.p95),
        p99: busiest((l) => l.eventLoopDelayMs.p99),
        max: busiest((l) => l.eventLoopDelayMs.max),
      },
    };
    say(
      `actions stopped after ${actedMs} ms (the run's process used ${Math.round(((cpu.user + cpu.system) / 1000 / actedMs) * 100)} % of a core); converging`,
    );

    // Convergence: every client holds exactly the server's live rows of its user's sites.
    const convergeStarted = Date.now();
    let divergent = options.clients;
    while (Date.now() - convergeStarted < options.convergeTimeoutMs) {
      await onAll({ type: 'sync' });
      const { rows } = await pool.query<{ entity: EntityName; id: string; site_id: string; data: Row }>(
        `SELECT entity, id, site_id, data FROM entities WHERE NOT deleted`,
      );
      const server: StoredRow[] = rows.map((r) => ({ entity: r.entity, id: r.id, siteId: r.site_id, data: r.data }));
      divergent = (await onAll({ type: 'check', rows: server })).reduce((sum, n) => sum + n, 0);
      if (divergent === 0) break;
      await sleep(1_000);
    }
    const convergenceMs = Date.now() - convergeStarted;

    const recorded = merge(await onAll({ type: 'finish' }));
    const deliveries = deliveriesOf(recorded);
    const texts = [await a.metrics(), bBeforeKill, await b.metrics()];
    const end = texts[0] ?? '';
    const killWindowEnd = restartedAt + KILL_GRACE_MS;
    const inKill = (at: number) => at >= killedAt && at <= killWindowEnd;
    const serverErrors = recorded.failures.filter((f) => f.kind === 'server' && !inKill(f.at)).length;
    const network = recorded.failures.filter((f) => f.kind === 'network' && !inKill(f.at)).length;
    const mutationsQueued = recorded.mutations;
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
      problems: sseProblems,
      setup: {
        clients: options.clients,
        users: userCount,
        sites: SITES,
        instances: 2,
        clientThreads: threadCount,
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
      failures: {
        offlinePeriods: recorded.offline.length,
        listenerTerminated: terminated.rowCount ?? 0,
        instanceKilled: true,
      },
      errors: {
        serverErrors,
        inKillWindow: recorded.failures.filter((f) => inKill(f.at)).length,
        network,
        statuses: recorded.statuses,
      },
      convergence: { ms: convergenceMs, divergent },
      harness,
    };
    if (divergent > 0)
      report.problems.push(`${divergent} clients did not converge within ${options.convergeTimeoutMs} ms`);
    if (serverErrors > 0) report.problems.push(`${serverErrors} answers 5xx outside the window of the killed instance`);
    if (network > 0) report.problems.push(`${network} failed connections outside the window of the killed instance`);
    if (steady.length === 0) report.problems.push('no delivery in the steady state was measured');
    // Latency is reported, not asserted: measured end to end it includes the client threads' own
    // queueing (see `harness`), which depends on the machine rather than on the system under test.
    report.passed = report.problems.length === 0;
    return report;
  } finally {
    // Ends every client with its thread, also when the run failed before `finish`.
    await Promise.all(threads.map((t) => t.terminate()));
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
