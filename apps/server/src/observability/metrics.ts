import { REJECTION_CODES } from '@fieldsync/sync-core';
import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NextFunction, Request, Response } from 'express';
import { createServer, type Server } from 'node:http';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';
import { DataSource } from 'typeorm';
import type { Pool } from 'pg';
import type { EnvironmentVariables } from '../config/config';
import { Db } from '../database/db';

/** Tables whose dead rows are reported: the ones every write updates or that the GC deletes from. */
export const WATCHED_TABLES = ['log_head', 'log_floor', 'change_log', 'clients', 'mutation_results'] as const;

/** Longest a query for the metrics may run: a scrape must answer even while the database struggles. */
const STATS_TIMEOUT_MS = 2_000;

interface DatabaseStats {
  head: number;
  floor: number;
  logBytes: number;
  queueUsage: number;
  oldestXminSeconds: number;
  deadTuples: Partial<Record<(typeof WATCHED_TABLES)[number], number>>;
}

/**
 * The application's Prometheus metrics, in a registry of its own (prom-client), served on
 * METRICS_PORT by {@link MetricsServer}. Names follow the Prometheus naming guide: base units in the
 * name (`_seconds`, `_bytes`), `_total` for counters. Labels take values from fixed sets only (codes,
 * outcomes, route templates, table names): never a user, client or site id, so the number of series
 * does not grow with the data.
 *
 * Figures read from the database (the log's size, dead rows, the oldest transaction, the
 * notification queue) are the same on every instance: aggregate them with `max`, the counters with
 * `sum`.
 */
@Injectable()
export class Metrics {
  readonly registry = new Registry();

  /** Task 3.3.8: write to delivery. Observed per change a pull returns: now minus the change's time. */
  readonly changeDelivery = new Histogram({
    name: 'fieldsync_change_delivery_seconds',
    help: 'Time from a change being written to another client pulling it (for an offline client, includes its time offline)',
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300, 3_600, 86_400],
    registers: [this.registry],
  });

  readonly pokeDelay = new Histogram({
    name: 'fieldsync_poke_delay_seconds',
    help: 'Time from a change being announced in its transaction to the poke being written to a stream',
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });

  readonly mutations = new Counter({
    name: 'fieldsync_mutations_total',
    help: 'Mutations handled, by outcome: applied, rejected, or a copy of one handled before',
    labelNames: ['outcome'] as const,
    registers: [this.registry],
  });

  /** Task 3.3.8: rejected mutations by code (each mutation once, not its copies). */
  readonly rejections = new Counter({
    name: 'fieldsync_mutations_rejected_total',
    help: 'Mutations rejected, by rejection code',
    labelNames: ['code'] as const,
    registers: [this.registry],
  });

  /** Task 3.3.8: full reloads the server asked for (410 RESET_REQUIRED). */
  readonly resets = new Counter({
    name: 'fieldsync_resets_total',
    help: 'Answers 410 RESET_REQUIRED: the client must reload its state from a snapshot',
    labelNames: ['route', 'reason'] as const,
    registers: [this.registry],
  });

  readonly snapshots = new Counter({
    name: 'fieldsync_snapshots_started_total',
    help: 'Snapshots started (first pages): new clients and clients reloading after a reset',
    registers: [this.registry],
  });

  readonly httpDuration = new Histogram({
    name: 'fieldsync_http_request_duration_seconds',
    help: 'Duration of HTTP requests (notification streams excluded), by route template, method and status class (aborted: the connection closed before the answer)',
    labelNames: ['route', 'method', 'status_class'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });

  readonly listenReconnects = new Counter({
    name: 'fieldsync_listen_reconnects_total',
    help: 'Times the connection that listens for changes was lost and connected again',
    registers: [this.registry],
  });

  readonly notifications = new Counter({
    name: 'fieldsync_notifications_received_total',
    help: 'Change announcements received by this instance',
    registers: [this.registry],
  });

  readonly collectErrors: Counter<'source'>;

  /** Read on each scrape; set by the services that hold the figures (see {@link watchStreams}). */
  private openStreams: (() => number) | undefined;
  private listening: (() => boolean) | undefined;
  /** The read in progress: the gauges of one scrape share it (prom-client collects them all at once). */
  private stats: Promise<DatabaseStats | undefined> | undefined;

  constructor(
    private readonly db: Db,
    private readonly dataSource: DataSource,
  ) {
    collectDefaultMetrics({ register: this.registry });
    // prom-client exports a labelled series only once it is incremented, so the first rejection of a
    // code would appear already at 1 and `increase()` would not see it (an alert on INTERNAL would
    // stay silent). Every code is exported from 0 instead (Prometheus "Avoid missing metrics").
    for (const code of REJECTION_CODES) this.rejections.inc({ code }, 0);
    // prom-client calls a gauge's collect with the gauge as `this`, so the figures are reached
    // through these.
    const stats = () => this.databaseStats();
    const openStreams = () => this.openStreams?.();
    const listening = () => this.listening?.();
    const pool = () => this.pool();
    this.collectErrors = new Counter({
      name: 'fieldsync_metrics_collect_errors_total',
      help: 'Scrapes that could not read figures from their source',
      labelNames: ['source'] as const,
      registers: [this.registry],
      // Waits for this scrape's read of the database, so a failure shows in the same scrape.
      async collect() {
        await stats();
      },
    });
    const fromDatabase = (name: string, help: string, read: (s: DatabaseStats) => number) =>
      new Gauge({
        name,
        help,
        registers: [this.registry],
        // prom-client calls collect on every scrape; not an arrow function (prom-client README).
        async collect() {
          const figures = await stats();
          if (figures !== undefined) this.set(read(figures));
        },
      });
    // Task 3.3.8: the size of the change log. Versions have no gaps and the GC removes a prefix, so
    // the entries are exactly head - floor, without counting rows.
    fromDatabase('fieldsync_change_log_entries', 'Entries in the change log', (s) => s.head - s.floor);
    fromDatabase('fieldsync_change_log_head_version', 'Highest version in the change log', (s) => s.head);
    fromDatabase('fieldsync_change_log_floor_version', 'Highest version the GC removed', (s) => s.floor);
    fromDatabase('fieldsync_change_log_bytes', 'Size of the change log with its indexes', (s) => s.logBytes);
    fromDatabase(
      'fieldsync_notification_queue_usage_ratio',
      'Fraction of the Postgres notification queue in use (NOTIFY fails at commit when it is full)',
      (s) => s.queueUsage,
    );
    fromDatabase(
      'fieldsync_db_oldest_xmin_age_seconds',
      'Age of the oldest transaction of this database that holds back vacuum (backend_xmin)',
      (s) => s.oldestXminSeconds,
    );
    new Gauge({
      name: 'fieldsync_table_dead_tuples',
      help: 'Dead rows of the tables every write updates or the GC deletes from (pg_stat_user_tables)',
      labelNames: ['table'] as const,
      registers: [this.registry],
      async collect() {
        const figures = await stats();
        if (figures === undefined) return;
        for (const table of WATCHED_TABLES) this.set({ table }, figures.deadTuples[table] ?? 0);
      },
    });
    // Task 3.3.8: active streams.
    new Gauge({
      name: 'fieldsync_streams_open',
      help: 'Notification streams open on this instance',
      registers: [this.registry],
      collect() {
        const open = openStreams();
        if (open !== undefined) this.set(open);
      },
    });
    new Gauge({
      name: 'fieldsync_listen_connected',
      help: '1 while this instance listens for change announcements, 0 otherwise',
      registers: [this.registry],
      collect() {
        const on = listening();
        if (on !== undefined) this.set(on ? 1 : 0);
      },
    });
    new Gauge({
      name: 'fieldsync_db_pool_connections',
      help: "Connections of this instance's database pool, by state",
      labelNames: ['state'] as const,
      registers: [this.registry],
      collect() {
        const connections = pool();
        if (connections === undefined) return;
        this.set({ state: 'total' }, connections.totalCount);
        this.set({ state: 'idle' }, connections.idleCount);
        this.set({ state: 'waiting' }, connections.waitingCount);
      },
    });
  }

  /**
   * The services that hold a figure hand it over themselves, since they depend on the metrics (a
   * dependency the other way round would be a cycle).
   */
  watchStreams(count: () => number): void {
    this.openStreams = count;
  }

  watchListener(listening: () => boolean): void {
    this.listening = listening;
  }

  /** Counts a mutation handled for the first time or a copy of one, and a rejection by its code. */
  mutationHandled(outcome: 'applied' | 'rejected' | 'duplicate', code?: string): void {
    this.mutations.inc({ outcome });
    if (outcome === 'rejected' && code !== undefined) this.rejections.inc({ code });
  }

  /**
   * Express middleware that times every request but the notification streams (whose duration is
   * the connection's life) by the route template Express matched, so the labels stay a fixed set.
   */
  httpMiddleware(): (req: Request, res: Response, next: NextFunction) => void {
    return (req, res, next) => {
      const end = this.httpDuration.startTimer();
      let timed = false;
      // Once per request: when the answer is sent ('finish'), or when the connection closes before
      // that ('close' alone), as for a client that gave up waiting, which is counted as `aborted`.
      const observe = () => {
        if (timed) return;
        timed = true;
        const route: unknown = (req.route as { path?: unknown } | undefined)?.path;
        if (route === '/sync/stream') return;
        end({
          route: typeof route === 'string' ? route : 'unmatched',
          method: req.method,
          status_class: res.writableFinished ? `${Math.floor(res.statusCode / 100)}xx` : 'aborted',
        });
      };
      res.once('finish', observe);
      res.once('close', observe);
      next();
    };
  }

  /** The pg pool under TypeORM's DataSource (PostgresDriver.master), if it is open. */
  private pool(): Pick<Pool, 'totalCount' | 'idleCount' | 'waitingCount'> | undefined {
    const driver = this.dataSource.driver as { master?: Pick<Pool, 'totalCount' | 'idleCount' | 'waitingCount'> };
    return this.dataSource.isInitialized ? driver.master : undefined;
  }

  /** The database figures of this scrape: one read-only query with a short statement timeout. */
  private databaseStats(): Promise<DatabaseStats | undefined> {
    this.stats ??= this.readStats().finally(() => {
      this.stats = undefined;
    });
    return this.stats;
  }

  /**
   * The figures, or undefined when they cannot be read within STATS_TIMEOUT_MS: the time bounds the
   * wait for a pooled connection as well (an exhausted pool queues without a limit), not only the
   * query, so a scrape answers even then.
   */
  private async readStats(): Promise<DatabaseStats | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('the figures of the database took too long')), STATS_TIMEOUT_MS);
    });
    try {
      return await Promise.race([this.queryStats(), timeout]);
    } catch {
      // The other metrics are still served; the figures of the database keep their last values.
      this.collectErrors.inc({ source: 'database' });
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private queryStats(): Promise<DatabaseStats | undefined> {
    return this.db.tx(
      async (c) => {
        await c.query(`SET LOCAL statement_timeout = ${STATS_TIMEOUT_MS}`);
        const { rows } = await c.query<{
          head: string;
          floor: string;
          log_bytes: string;
          queue: number;
          xmin_age: number;
          dead: Record<string, number> | null;
        }>(
          `SELECT h.version AS head, f.version AS floor,
                    pg_total_relation_size('change_log') AS log_bytes,
                    pg_notification_queue_usage() AS queue,
                    (SELECT coalesce(max(extract(epoch FROM now() - xact_start)), 0)::float8
                       FROM pg_stat_activity
                      WHERE datname = current_database() AND backend_xmin IS NOT NULL
                        AND pid <> pg_backend_pid()) AS xmin_age,
                    (SELECT json_object_agg(relname, n_dead_tup)
                       FROM pg_stat_user_tables WHERE relname = ANY($1::text[])) AS dead
               FROM log_head h, log_floor f WHERE h.id = 1 AND f.id = 1`,
          [WATCHED_TABLES],
        );
        const row = rows[0];
        if (row === undefined) return undefined;
        return {
          head: Number(row.head),
          floor: Number(row.floor),
          logBytes: Number(row.log_bytes),
          queueUsage: Number(row.queue),
          oldestXminSeconds: Number(row.xmin_age),
          deadTuples: row.dead ?? {},
        };
      },
      { readOnly: true },
    );
  }
}

/**
 * Serves `GET /metrics` on METRICS_PORT and METRICS_HOST, apart from the API, so that the API's port
 * never exposes the server's internals. Started once the application is built and closed before the
 * database pool.
 */
@Injectable()
export class MetricsServer implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MetricsServer.name);
  private server: Server | undefined;

  constructor(
    private readonly metrics: Metrics,
    private readonly config: ConfigService<EnvironmentVariables, true>,
  ) {}

  /** The port it listens on (METRICS_PORT, or the one the system chose for 0). */
  get port(): number | undefined {
    const address = this.server?.address();
    return typeof address === 'object' && address !== null ? address.port : undefined;
  }

  async onApplicationBootstrap(): Promise<void> {
    const server = createServer((req, res) => {
      if (req.method !== 'GET' || req.url?.split('?')[0] !== '/metrics') {
        res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found\n');
        return;
      }
      this.metrics.registry
        .metrics()
        .then((text) => res.writeHead(200, { 'Content-Type': this.metrics.registry.contentType }).end(text))
        .catch((err: unknown) => {
          this.logger.error({ event: 'metrics.failed', err }, 'The metrics could not be collected');
          res.writeHead(500, { 'Content-Type': 'text/plain' }).end('The metrics could not be collected\n');
        });
    });
    const port = this.config.get('METRICS_PORT', { infer: true });
    const host = this.config.get('METRICS_HOST', { infer: true });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        // A later failure of the endpoint (running out of file descriptors) is logged; without a
        // listener the event would end the process.
        server.on('error', (err) => this.logger.error({ event: 'metrics.failed', err }, 'The metrics endpoint failed'));
        resolve();
      });
    });
    this.server = server;
    this.logger.log({ event: 'metrics.listening', host, port: this.port }, 'Metrics served at /metrics');
  }

  onModuleDestroy(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    return new Promise((resolve) => {
      if (!server) return resolve();
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}
