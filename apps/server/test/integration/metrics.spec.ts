import { randomUUID } from 'node:crypto';
import {
  asMutationId,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  type Mutation,
  type PushResponse,
} from '@fieldsync/sync-core';
import { precondition } from '@fieldsync/test-kit';
import { GcService } from '../../src/sync/gc.service';
import { MetricsServer } from '../../src/observability/metrics';
import type { TestUser } from '../support/fixtures';
import { startApp } from '../support/app';
import { describeWithDb, useIntegration } from '../support/integration';
import { eventually, listenOnLoopback, openStream } from '../support/stream';

/** The value of one series in a Prometheus text exposition, or undefined when it is not there. */
function valueOf(text: string, name: string, labels: Record<string, string> = {}): number | undefined {
  const wanted = Object.entries(labels);
  for (const line of text.split('\n')) {
    if (line.startsWith('#')) continue;
    const match = /^([a-zA-Z_:][\w:]*)(?:\{([^}]*)\})? (\S+)$/.exec(line);
    if (!match || match[1] !== name) continue;
    const present = new Map(
      [...(match[2] ?? '').matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)].map((m) => [m[1], m[2]] as const),
    );
    if (present.size === wanted.length && wanted.every(([k, v]) => present.get(k) === v)) return Number(match[3]);
  }
  return undefined;
}

/** The names and labels of every series, without values: what grows with cardinality. */
const seriesOf = (text: string) =>
  new Set(
    text
      .split('\n')
      .filter((line) => line !== '' && !line.startsWith('#'))
      .map((line) => line.slice(0, line.lastIndexOf(' '))),
  );

/**
 * Task 3.3.8: the metrics on METRICS_PORT, each moved by the event it counts, and nowhere else; their
 * labels come from fixed sets, so more clients add no series, and they carry no secret.
 */
describeWithDb('metrics', () => {
  const ctx = useIntegration({ STREAM_HEARTBEAT_MS: '1000' });
  let site: string;
  let tech: TestUser;

  beforeAll(async () => {
    site = await ctx.fixtures.site();
    tech = await ctx.fixtures.technician(site);
  });

  async function scrape(): Promise<string> {
    const port = ctx.server.app.get(MetricsServer).port;
    precondition(port !== undefined, 'the metrics endpoint listens');
    const res = await fetch(`http://127.0.0.1:${port}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/plain; version=0\.0\.4/);
    return res.text();
  }

  const create = (id: number, siteId = site): Mutation => ({
    id: asMutationId(id),
    name: 'ticket.create',
    args: { id: randomUUID(), siteId, title: 'T', description: '' },
  });
  const push = (clientId: string, mutations: Mutation[], user = tech) =>
    ctx.api.post<PushResponse>('/sync/push', { clientId, mutations }, user.token);

  it('serves /metrics on its own port only', async () => {
    expect((await ctx.api.get('/metrics', tech.token)).status).toBe(404);
    const port = ctx.server.app.get(MetricsServer).port;
    expect(port).not.toBeUndefined();
    expect((await fetch(`http://127.0.0.1:${port}/sync/pull`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/metrics`, { method: 'POST' })).status).toBe(404);
    const text = await scrape();
    // The process's own figures (prom-client default metrics) are there too.
    expect(valueOf(text, 'process_cpu_user_seconds_total')).toBeGreaterThanOrEqual(0);
  });

  it('counts mutations by outcome, rejections by code once, and copies as copies', async () => {
    const before = await scrape();
    const clientId = randomUUID();
    const reject: Mutation = {
      id: asMutationId(2),
      name: 'ticket.setStatus',
      args: { id: randomUUID(), from: 'open', to: 'done' },
    };
    const first = await push(clientId, [create(1), reject]);
    expect(first.status).toBe(201);
    const rejection = first.body.results[1];
    precondition(rejection?.status === 'rejected', 'the second mutation is rejected');
    // The same batch again: two copies.
    expect((await push(clientId, [create(1), reject])).status).toBe(201);
    const after = await scrape();
    const delta = (name: string, labels: Record<string, string>) =>
      (valueOf(after, name, labels) ?? 0) - (valueOf(before, name, labels) ?? 0);
    expect({
      applied: delta('fieldsync_mutations_total', { outcome: 'applied' }),
      rejected: delta('fieldsync_mutations_total', { outcome: 'rejected' }),
      duplicate: delta('fieldsync_mutations_total', { outcome: 'duplicate' }),
      byCode: delta('fieldsync_mutations_rejected_total', { code: rejection.code }),
    }).toEqual({ applied: 1, rejected: 1, duplicate: 2, byCode: 1 });
    // The push was timed under its route template.
    expect(
      valueOf(after, 'fieldsync_http_request_duration_seconds_count', {
        route: '/sync/push',
        method: 'POST',
        status_class: '2xx',
      }),
    ).toBeGreaterThanOrEqual(2);
  });

  it('measures the delay to each client pull and to each poke, and counts open streams', async () => {
    const port = await listenOnLoopback(ctx.server.app);
    const before = await scrape();
    expect(valueOf(before, 'fieldsync_streams_open')).toBe(0);
    expect(valueOf(before, 'fieldsync_listen_connected')).toBe(1);
    const stream = await openStream(port, { authorization: `Bearer ${tech.token}` });
    try {
      expect(await eventually(() => stream.text().includes('event: ready'), 2_000)).toBe(true);
      expect(valueOf(await scrape(), 'fieldsync_streams_open')).toBe(1);

      expect((await push(randomUUID(), [create(1)])).status).toBe(201);
      expect(await eventually(() => stream.text().includes('event: poke'), 2_000)).toBe(true);
      const pulled = await ctx.api.get<{ changes: unknown[] }>('/sync/pull?cursor=0', tech.token);
      expect(pulled.status).toBe(200);

      const after = await scrape();
      const count = (name: string) => (valueOf(after, name) ?? 0) - (valueOf(before, name) ?? 0);
      expect(count('fieldsync_change_delivery_seconds_count')).toBe(pulled.body.changes.length);
      expect(count('fieldsync_poke_delay_seconds_count')).toBe(1);
      expect(count('fieldsync_notifications_received_total')).toBe(1);
    } finally {
      stream.close();
    }
    expect(await eventually(async () => valueOf(await scrape(), 'fieldsync_streams_open') === 0, 2_000)).toBe(true);
  });

  it('times delivery to other clients only: the writer pulling its own change back is no delivery', async () => {
    // From the head: earlier tests' changes were written by other clients, and would count.
    const { rows } = await ctx.db.query<{ version: string }>(`SELECT version FROM log_head WHERE id = 1`);
    const head = rows[0]?.version ?? '0';
    const writer = randomUUID();
    expect((await push(writer, [create(1)])).status).toBe(201);
    const deliveries = async () => valueOf(await scrape(), 'fieldsync_change_delivery_seconds_count') ?? 0;
    const pullAs = (clientId: string) =>
      ctx.api.get<{ changes: unknown[] }>(`/sync/pull?cursor=${head}&clientId=${clientId}`, tech.token);

    const before = await deliveries();
    const own = await pullAs(writer);
    expect(own.status).toBe(200);
    expect(own.body.changes).toHaveLength(1);
    expect(await deliveries()).toBe(before);

    const other = await pullAs(randomUUID());
    expect(other.status).toBe(200);
    expect(other.body.changes).toHaveLength(1);
    expect(await deliveries()).toBe(before + 1);
  });

  it('reports the size of the change log, which the GC reduces, and resets and snapshots', async () => {
    expect((await push(randomUUID(), [create(1), create(2)])).status).toBe(201);
    const before = await scrape();
    const head = valueOf(before, 'fieldsync_change_log_head_version') ?? 0;
    expect(head).toBeGreaterThan(0);
    expect(valueOf(before, 'fieldsync_change_log_entries')).toBe(
      head - (valueOf(before, 'fieldsync_change_log_floor_version') ?? 0),
    );
    expect(valueOf(before, 'fieldsync_change_log_bytes')).toBeGreaterThan(0);

    // Every change is older than the retention: the GC removes the whole log.
    await ctx.db.query(`UPDATE change_log SET created_at = created_at - interval '30 days'`);
    await ctx.server.app.get(GcService).collect();
    const collected = await scrape();
    expect({
      entries: valueOf(collected, 'fieldsync_change_log_entries'),
      floor: valueOf(collected, 'fieldsync_change_log_floor_version'),
    }).toEqual({ entries: 0, floor: head });

    // A client behind the floor is told to reload, and does so with a snapshot.
    expect((await ctx.api.get('/sync/pull?cursor=0', tech.token)).status).toBe(410);
    expect((await ctx.api.get('/sync/snapshot', tech.token)).status).toBe(200);
    // Loading only granted sites is not a full reload.
    expect((await ctx.api.get(`/sync/snapshot?sites=${site}`, tech.token)).status).toBe(200);
    const after = await scrape();
    const delta = (name: string, labels: Record<string, string> = {}) =>
      (valueOf(after, name, labels) ?? 0) - (valueOf(collected, name, labels) ?? 0);
    expect({
      resets: delta('fieldsync_resets_total', { route: 'pull', reason: 'below_floor' }),
      snapshots: delta('fieldsync_snapshots_started_total'),
    }).toEqual({ resets: 1, snapshots: 1 });
  });

  it('reports the database: pool, dead rows, the oldest transaction and the notification queue', async () => {
    const text = await scrape();
    expect(valueOf(text, 'fieldsync_db_pool_connections', { state: 'total' })).toBeGreaterThan(0);
    for (const table of ['log_head', 'log_floor', 'change_log', 'clients', 'mutation_results']) {
      expect(valueOf(text, 'fieldsync_table_dead_tuples', { table })).toBeGreaterThanOrEqual(0);
    }
    expect(valueOf(text, 'fieldsync_notification_queue_usage_ratio')).toBeGreaterThanOrEqual(0);

    // A transaction that holds back vacuum shows as the oldest one.
    const holder = await ctx.db.connect();
    try {
      await holder.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await holder.query('SELECT 1');
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      expect(valueOf(await scrape(), 'fieldsync_db_oldest_xmin_age_seconds')).toBeGreaterThanOrEqual(1);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(valueOf(text, 'fieldsync_metrics_collect_errors_total', { source: 'database' })).toBeUndefined();
  });

  it('still answers when the database does not, and counts the figures it could not read', async () => {
    const before = await scrape();
    const holder = await ctx.db.connect();
    let during: string;
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE log_floor IN ACCESS EXCLUSIVE MODE');
      // The query for the figures gives up after its own statement timeout (2 s).
      const started = Date.now();
      during = await scrape();
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(valueOf(during, 'fieldsync_metrics_collect_errors_total', { source: 'database' })).toBe(
      (valueOf(before, 'fieldsync_metrics_collect_errors_total', { source: 'database' }) ?? 0) + 1,
    );
    // The figures of the process and the last ones of the database are still there.
    expect(valueOf(during, 'fieldsync_streams_open')).toBe(0);
    expect(valueOf(during, 'fieldsync_change_log_head_version')).toBe(
      valueOf(before, 'fieldsync_change_log_head_version'),
    );
  });

  it('adds no series for more clients, users or sites, and names none of them', async () => {
    /** Every path a client takes: push (applied, rejected, copy), pull, snapshot, a refused request. */
    async function traffic(user: TestUser, siteId: string): Promise<string> {
      const clientId = randomUUID();
      const reject: Mutation = {
        id: asMutationId(2),
        name: 'ticket.setStatus',
        args: { id: randomUUID(), from: 'open', to: 'done' },
      };
      await push(clientId, [create(1, siteId), reject], user);
      await push(clientId, [create(1, siteId)], user);
      await ctx.api.get(`/sync/pull?cursor=0&clientId=${clientId}`, user.token);
      await ctx.api.get('/sync/snapshot', user.token);
      await ctx.api.get('/me', 'not a token');
      return clientId;
    }
    await traffic(tech, site);
    const baseline = seriesOf(await scrape());

    const seen: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const other = await ctx.fixtures.site(`Site ${i}`);
      const user = await ctx.fixtures.technician(other);
      seen.push(user.token, user.id, other, await traffic(user, other));
    }
    const text = await scrape();
    // The runtime's default metrics (prom-client: nodejs_*, process_*) gain series as the process runs,
    // a garbage collection `kind` the first time V8 runs one of that kind, whatever the traffic. Every
    // other series, whatever its name, must not grow with clients, users or sites.
    const runtime = (series: string) => series.startsWith('nodejs_') || series.startsWith('process_');
    expect([...seriesOf(text)].filter((series) => !runtime(series) && !baseline.has(series))).toEqual([]);
    // Every series, the runtime's too, is checked for the values of the clients.
    expect(seen.filter((value) => text.includes(value))).toEqual([]);
  });
});

/** A server with one pooled connection, which a request blocked on a lock holds. */
describeWithDb('metrics while the database pool is exhausted', () => {
  const ctx = useIntegration();

  it('answers a scrape within its time limit, counts an aborted request, and keeps the figures', async () => {
    const server = await startApp(ctx.database.url, { DB_POOL_MAX: '1', DB_LOCK_TIMEOUT_MS: '20000' });
    const holder = await ctx.db.connect();
    try {
      const site = await ctx.fixtures.site();
      const tech = await ctx.fixtures.technician(site);
      const port = await listenOnLoopback(server.app);
      const metricsPort = server.app.get(MetricsServer).port;
      const scrape = async () => (await fetch(`http://127.0.0.1:${metricsPort}/metrics`)).text();
      const before = await scrape();

      // A push that waits for a lock holds the only pooled connection; its client gives up.
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE clients IN ACCESS EXCLUSIVE MODE');
      const giveUp = new AbortController();
      const push = fetch(`http://127.0.0.1:${port}/sync/push`, {
        method: 'POST',
        signal: giveUp.signal,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${tech.token}`,
          [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
        },
        body: JSON.stringify({ clientId: randomUUID(), mutations: [] }),
      }).catch(() => undefined);
      await eventually(async () => {
        const { rows } = await ctx.db.query<{ waiting: number }>(
          `SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        return (rows[0]?.waiting ?? 0) > 0;
      }, 5_000);

      const started = Date.now();
      const during = await scrape();
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(valueOf(during, 'fieldsync_metrics_collect_errors_total', { source: 'database' })).toBe(
        (valueOf(before, 'fieldsync_metrics_collect_errors_total', { source: 'database' }) ?? 0) + 1,
      );
      expect(valueOf(during, 'fieldsync_change_log_head_version')).toBe(
        valueOf(before, 'fieldsync_change_log_head_version'),
      );
      expect(valueOf(during, 'fieldsync_db_pool_connections', { state: 'waiting' })).toBeGreaterThanOrEqual(1);

      giveUp.abort();
      await push;
      const aborted = { route: '/sync/push', method: 'POST', status_class: 'aborted' };
      expect(
        await eventually(
          async () => valueOf(await scrape(), 'fieldsync_http_request_duration_seconds_count', aborted) === 1,
          3_000,
        ),
      ).toBe(true);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
      await server.close();
    }
  }, 30_000);
});
