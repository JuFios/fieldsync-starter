import { startApp, type RunningApp } from '../support/app';
import { createTestDatabase, type TestDatabase } from '../support/database';
import { SchedulerRegistry } from '@nestjs/schedule';
import { GC_INTERVAL_NAME, GcService } from '../../src/sync/gc.service';
import { Api } from '../support/http';
import { describeWithDb } from '../support/integration';

describeWithDb('server startup', () => {
  const databases: TestDatabase[] = [];
  afterAll(() => Promise.all(databases.map((d) => d.drop())));

  async function database(opts: { empty?: boolean } = {}): Promise<TestDatabase> {
    const db = await createTestDatabase(opts);
    databases.push(db);
    return db;
  }

  it('refuses to start until the migrations have been applied', async () => {
    const db = await database({ empty: true });
    let server: RunningApp | undefined;
    let error: unknown;
    try {
      server = await startApp(db.url);
    } catch (err) {
      error = err;
    } finally {
      await server?.close();
    }
    expect(String(error)).toContain('pending migrations: InitialSchema1795564800000');
    expect(String(error)).toContain('npm run migrate');
  });

  it('seeds the demo data when SEED_DEMO is true, idempotently', async () => {
    const db = await database();
    for (let start = 0; start < 2; start += 1) {
      const server = await startApp(db.url, { SEED_DEMO: 'true' });
      try {
        const me = await new Api(server.app).get<{ role: string; sites: Array<{ name: string }> }>(
          '/me',
          'tech-a-token',
        );
        expect(me.status).toBe(200);
        expect(me.body).toMatchObject({ role: 'technician', sites: [{ name: 'North Plant' }] });
        const admin = await new Api(server.app).get<{ sites: unknown[] }>('/me', 'admin-token');
        expect(admin.body.sites).toHaveLength(2);
      } finally {
        await server.close();
      }
    }
  });

  it('does not seed anything when SEED_DEMO is false', async () => {
    const db = await database();
    const server = await startApp(db.url, { SEED_DEMO: 'false' });
    try {
      expect((await new Api(server.app).get('/me', 'tech-a-token')).status).toBe(401);
    } finally {
      await server.close();
    }
  });

  it('fails at once, without connection retries, when the database cannot be reached', async () => {
    const db = await database();
    const url = new URL(db.url);
    url.password = 'wrong-password';
    const started = Date.now();
    await expect(startApp(url.toString())).rejects.toThrow(/password authentication failed/);
    // @nestjs/typeorm retries 9 times, 3 s apart, unless told not to.
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  describe('API documentation', () => {
    it('is not served by default', async () => {
      const server = await startApp((await database()).url);
      try {
        expect((await new Api(server.app).get('/docs-json')).status).toBe(404);
      } finally {
        await server.close();
      }
    });

    it('describes every route and the bearer scheme when API_DOCS_ENABLED is true, without a token', async () => {
      const server = await startApp((await database()).url, { API_DOCS_ENABLED: 'true' });
      try {
        const res = await new Api(server.app).get<{
          paths: Record<string, unknown>;
          components: { securitySchemes: Record<string, { scheme: string }> };
        }>('/docs-json');
        expect(res.status).toBe(200);
        expect(Object.keys(res.body.paths).sort()).toEqual([
          '/health',
          '/health/live',
          '/health/ready',
          '/me',
          '/sync/clients/{clientId}',
          '/sync/pull',
          '/sync/push',
          '/sync/snapshot',
          '/sync/stream',
        ]);
        expect(res.body.components.securitySchemes.bearer?.scheme).toBe('bearer');
        // A push stops with 401 when the token is replaced while its batch is applied.
        expect(JSON.stringify(res.body.paths['/sync/push'])).toContain(
          'replaced or revoked while the batch was applied',
        );
        // A token in the URL ends up in logs and history; the docs must not recommend it.
        expect(JSON.stringify(res.body.paths['/sync/stream'])).not.toMatch(/token=/);
        expect((await new Api(server.app).get('/docs')).status).toBe(200);
      } finally {
        await server.close();
      }
    });

    it('describes the answer of /me from its DTO', async () => {
      const server = await startApp((await database()).url, { API_DOCS_ENABLED: 'true' });
      try {
        const res = await new Api(server.app).get<{
          paths: Record<string, Record<string, { responses: Record<string, { content?: unknown }> }>>;
          components: { schemas: Record<string, { required?: string[]; properties: Record<string, unknown> }> };
        }>('/docs-json');
        expect(res.body.paths['/me']?.get?.responses['200']?.content).toEqual({
          'application/json': { schema: { $ref: '#/components/schemas/MeResponseDto' } },
        });
        const { MeResponseDto: me, SiteDto: site } = res.body.components.schemas;
        expect([me?.required?.sort(), site?.required?.sort()]).toEqual([
          ['id', 'role', 'sites'],
          ['id', 'name'],
        ]);
      } finally {
        await server.close();
      }
    });

    it('says what a client id that is not a UUID is answered when it is retired', async () => {
      const server = await startApp((await database()).url, { API_DOCS_ENABLED: 'true' });
      try {
        const res = await new Api(server.app).get<{
          paths: Record<string, Record<string, { responses: Record<string, { description: string }> }>>;
        }>('/docs-json');
        expect(res.body.paths['/sync/clients/{clientId}']?.delete?.responses['400']?.description).toContain(
          'BAD_REQUEST',
        );
      } finally {
        await server.close();
      }
    });

    it('describes the push body and the pull query from their DTOs', async () => {
      const server = await startApp((await database()).url, { API_DOCS_ENABLED: 'true' });
      try {
        const res = await new Api(server.app).get<{
          paths: Record<
            string,
            Record<string, { parameters?: Array<{ name: string; in: string; required?: boolean }> }>
          >;
          components: { schemas: Record<string, { required?: string[]; properties: Record<string, unknown> }> };
        }>('/docs-json');
        const pull = res.body.paths['/sync/pull']?.get?.parameters ?? [];
        expect(pull.map((p) => [p.name, p.in, p.required ?? false]).sort()).toEqual([
          ['FieldSync-Protocol', 'header', true],
          ['clientId', 'query', false],
          ['cursor', 'query', false],
          ['limit', 'query', false],
        ]);
        const responses = (path: string, method: string) =>
          Object.keys(
            ((res.body.paths[path]?.[method] ?? { responses: {} }) as unknown as { responses: Record<string, unknown> })
              .responses,
          ).sort();
        expect(responses('/sync/push', 'post')).toEqual([
          '201',
          '400',
          '401',
          '403',
          '409',
          '410',
          '413',
          '429',
          '500',
          '503',
        ]);
        expect(responses('/sync/pull', 'get')).toEqual(['200', '400', '401', '403', '410', '429', '500', '503']);
        expect(responses('/sync/snapshot', 'get')).toEqual(['200', '400', '401', '410', '429', '500', '503']);
        const snapshot = res.body.paths['/sync/snapshot']?.get?.parameters ?? [];
        expect(snapshot.map((p) => [p.name, p.in, p.required ?? false]).sort()).toEqual([
          ['FieldSync-Protocol', 'header', true],
          ['afterEntity', 'query', false],
          ['afterId', 'query', false],
          ['afterSite', 'query', false],
          ['limit', 'query', false],
          ['sites', 'query', false],
          ['watermark', 'query', false],
        ]);
        const { PushRequestDto, MutationDto } = res.body.components.schemas;
        expect([PushRequestDto?.required, MutationDto?.required]).toEqual([
          ['clientId', 'mutations'],
          ['id', 'name', 'args'],
        ]);
      } finally {
        await server.close();
      }
    });
  });

  it('runs the GC on its interval while the server runs and stops it when the server closes', async () => {
    const server = await startApp((await database()).url, { GC_INTERVAL_MS: '1000' });
    const scheduler = server.app.get(SchedulerRegistry);
    const collect = jest.spyOn(server.app.get(GcService), 'collect');
    let runs: number;
    try {
      expect(scheduler.getIntervals()).toEqual([GC_INTERVAL_NAME]);
      // The interval started during init, before the spy: wait for a run instead of timing one.
      const deadline = Date.now() + 5_000;
      while (collect.mock.calls.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(collect).toHaveBeenCalled();
    } finally {
      await server.close();
      runs = collect.mock.calls.length;
    }
    expect(scheduler.getIntervals()).toEqual([]);
    // Longer than one period: a timer that survived the close would have run again.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(collect).toHaveBeenCalledTimes(runs);
  });
});
