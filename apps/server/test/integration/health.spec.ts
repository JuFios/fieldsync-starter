import { HttpShutdownService } from '../../src/health/http-shutdown.service';
import { ChangeListener } from '../../src/notifications/change-listener.service';
import { quoteIdent, withMaintenanceClient } from '../support/database';
import { describeWithDb, TEST_APPLICATION_NAME, useIntegration } from '../support/integration';
import { eventually } from '../support/stream';

interface HealthBody {
  status: 'ok' | 'error';
  info?: Record<string, { status: string }>;
  error?: Record<string, { status: string }>;
  details: Record<string, { status: string } & Record<string, unknown>>;
}

const downOf = (body: HealthBody) =>
  Object.entries(body.details)
    .filter(([, check]) => check.status === 'down')
    .map(([name]) => name)
    .sort();

/**
 * Liveness and readiness (`@nestjs/terminus`). Readiness turns down for each thing the server needs
 * to serve its clients and back up once it is there again; neither answer shows anything about the
 * database beyond the name of the failed check.
 */
describeWithDb('health', () => {
  const ctx = useIntegration({ LISTEN_HEALTHCHECK_MS: '1000' });
  const ready = () => ctx.api.get<HealthBody>('/health/ready');
  const isReady = async () => (await ready()).status === 200;

  it('is live, and ready with every check up', async () => {
    const live = await ctx.api.get<HealthBody>('/health/live');
    expect({ status: live.status, body: live.body.status }).toEqual({ status: 200, body: 'ok' });
    // Terminus answers health checks with caching disabled.
    expect(live.headers['cache-control']).toContain('no-store');
    expect(await eventually(isReady, 3_000)).toBe(true);
    const answer = await ready();
    expect(answer.body).toMatchObject({ status: 'ok', error: {} });
    expect(Object.keys(answer.body.details).sort()).toEqual(['database', 'listener', 'migrations', 'shutdown']);
    // The original liveness answer stays as it was.
    expect((await ctx.api.get('/health')).body).toEqual({ status: 'ok', streams: 0 });
  });

  it('is not ready while the database refuses connections, and is again once it accepts them', async () => {
    expect(await eventually(isReady, 3_000)).toBe(true);
    const name = quoteIdent(new URL(ctx.database.url).pathname.slice(1));
    await withMaintenanceClient((c) => c.query(`ALTER DATABASE ${name} WITH ALLOW_CONNECTIONS false`));
    try {
      // The server's sessions end; the test's own pool keeps its open ones and makes no new ones.
      await withMaintenanceClient((c) =>
        c.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND application_name <> $2`,
          [name.replace(/"/g, ''), TEST_APPLICATION_NAME],
        ),
      );
      const answer = await ready();
      expect(answer.status).toBe(503);
      expect(downOf(answer.body)).toEqual(expect.arrayContaining(['database', 'migrations']));
      // Still live: restarting the process would not bring the database back.
      expect((await ctx.api.get('/health/live')).status).toBe(200);
      // Nothing about the database: no host, port, database or user name, no driver message.
      const text = JSON.stringify(answer.body);
      for (const secret of [
        new URL(ctx.database.url).hostname,
        name.replace(/"/g, ''),
        'fieldsync:',
        'refused',
        'not currently accepting',
      ]) {
        expect(text).not.toContain(secret);
      }
      expect(answer.headers['content-type']).toMatch(/^application\/json/);
    } finally {
      await withMaintenanceClient((c) => c.query(`ALTER DATABASE ${name} WITH ALLOW_CONNECTIONS true`));
    }
    // The listener connects again (with its backoff), and then the server is ready.
    expect(await eventually(isReady, 15_000)).toBe(true);
  }, 30_000);

  it('is not ready while a migration is pending', async () => {
    const { rows } = await ctx.db.query<{ name: string; timestamp: string }>(
      `DELETE FROM schema_migrations WHERE id = (SELECT max(id) FROM schema_migrations) RETURNING name, timestamp`,
    );
    try {
      const answer = await ready();
      expect(answer.status).toBe(503);
      expect(downOf(answer.body)).toEqual(['migrations']);
      expect(answer.body.details.migrations).toEqual({ status: 'down', pending: 1 });
    } finally {
      await ctx.db.query(`INSERT INTO schema_migrations (timestamp, name) VALUES ($1, $2)`, [
        rows[0]?.timestamp,
        rows[0]?.name,
      ]);
    }
    expect(await isReady()).toBe(true);
  });

  it('is not ready while it does not listen for changes', async () => {
    const listener = ctx.server.app.get(ChangeListener);
    expect(await eventually(() => listener.listening, 5_000)).toBe(true);
    // The database ends the listening session and accepts no new one for a while, so the listener
    // cannot connect again before the probe; the server's open pooled sessions stay.
    const name = new URL(ctx.database.url).pathname.slice(1);
    await withMaintenanceClient((c) => c.query(`ALTER DATABASE ${quoteIdent(name)} WITH ALLOW_CONNECTIONS false`));
    try {
      await withMaintenanceClient((c) =>
        c.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE datname = $1 AND application_name = 'fieldsync-server-listen'`,
          [name],
        ),
      );
      expect(await eventually(() => !listener.listening, 2_000)).toBe(true);
      const answer = await ready();
      expect(answer.status).toBe(503);
      expect(downOf(answer.body)).toContain('listener');
    } finally {
      await withMaintenanceClient((c) => c.query(`ALTER DATABASE ${quoteIdent(name)} WITH ALLOW_CONNECTIONS true`));
    }
    expect(await eventually(isReady, 15_000)).toBe(true);
  }, 20_000);

  it('is not ready once the application starts shutting down', async () => {
    // The first shutdown hook, as Nest calls it on SIGTERM: readiness turns down before connections close.
    ctx.server.app.get(HttpShutdownService).onModuleDestroy();
    const answer = await ready();
    expect(answer.status).toBe(503);
    expect(downOf(answer.body)).toEqual(['shutdown']);
  });
});
