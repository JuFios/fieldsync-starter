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

    it('describes every answer with the media type the server sends it in', async () => {
      type Response = { description: string; content?: Record<string, { schema?: unknown }> };
      type Document = {
        paths: Record<string, Record<string, { responses: Record<string, Response> }>>;
        components: {
          securitySchemes: Record<string, Record<string, unknown>>;
          schemas: Record<string, { required?: string[]; properties: Record<string, Record<string, unknown>> }>;
        };
      };
      const server = await startApp((await database()).url, { API_DOCS_ENABLED: 'true' });
      try {
        const doc = (await new Api(server.app).get<Document>('/docs-json')).body;
        const answers = Object.entries(doc.paths).flatMap(([path, operations]) =>
          Object.entries(operations).flatMap(([method, op]) =>
            Object.entries(op.responses).map(([status, response]) => ({ at: `${method} ${path} ${status}`, response })),
          ),
        );
        expect(answers.filter((a) => !a.response.description).map((a) => a.at)).toEqual([]);
        // The error filter answers every error as application/problem+json (problems.spec.ts); /health/ready
        // answers 503 with the health check's own JSON.
        const errors = answers.filter((a) => Number(a.at.split(' ')[2]) >= 400 && !a.at.startsWith('get /health'));
        expect(errors.length).toBeGreaterThan(0);
        for (const { at, response } of errors) {
          expect([at, response.content]).toEqual([
            at,
            { 'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDto' } } },
          ]);
        }
        expect(Object.keys(doc.paths['/sync/stream']?.get?.responses['200']?.content ?? {})).toEqual([
          'text/event-stream',
        ]);

        // Every route of the sync controller answers an unsupported protocol version, also those that
        // describe their own 400 and 503.
        for (const [path, method] of [
          ['/me', 'get'],
          ['/sync/push', 'post'],
          ['/sync/clients/{clientId}', 'delete'],
          ['/sync/pull', 'get'],
          ['/sync/snapshot', 'get'],
          ['/sync/stream', 'get'],
        ] as const) {
          const responses = doc.paths[path]?.[method]?.responses;
          expect([path, responses?.['400']?.description]).toEqual([
            path,
            expect.stringContaining('CLIENT_UPDATE_REQUIRED'),
          ]);
          expect([path, responses?.['503']?.description]).toEqual([
            path,
            expect.stringContaining('SERVER_UPDATE_REQUIRED'),
          ]);
        }

        // The last snapshot page has `next: null`. OpenAPI 3.0 adds null only to a schema with a type,
        // so a $ref (or an allOf of one) beside `nullable` would refuse it.
        const next = doc.components.schemas['SnapshotPageDto']?.properties['next'];
        expect(next).toMatchObject({ type: 'object', nullable: true, required: ['siteId', 'entity', 'id'] });
        expect(next).not.toHaveProperty('allOf');
        expect(next).not.toHaveProperty('$ref');
        // Every page carries `next`, null or not.
        expect(doc.components.schemas['SnapshotPageDto']?.required).toContain('next');

        // Ids, versions and cursors are integers: the server refuses 1.5 (request-validation.spec.ts).
        expect(JSON.stringify(doc)).not.toContain('"type":"number"');
        // The token is an opaque random value, not a JWT.
        expect(doc.components.securitySchemes['bearer']).toEqual({
          type: 'http',
          scheme: 'bearer',
          description: expect.any(String),
        });
      } finally {
        await server.close();
      }
    });

    it('describes the headers of the answers and the health routes as they answer', async () => {
      type Response = {
        description: string;
        headers?: Record<string, unknown>;
        content?: Record<string, { schema?: { example?: unknown }; example?: unknown }>;
      };
      type Document = { paths: Record<string, Record<string, { responses: Record<string, Response> }>> };
      const server = await startApp((await database()).url, { API_DOCS_ENABLED: 'true' });
      try {
        const api = new Api(server.app);
        const doc = (await api.get<Document>('/docs-json')).body;
        const answers = Object.entries(doc.paths).flatMap(([path, operations]) =>
          Object.entries(operations).flatMap(([method, op]) =>
            Object.entries(op.responses).map(([status, response]) => ({ path, method, status, response })),
          ),
        );
        const headersOf = (r: Response) => Object.keys(r.headers ?? {}).sort();
        // The server names every request (logging.ts), refusals included, except a body the body parser
        // refuses before the request logger runs.
        expect(
          answers
            .filter((a) => headersOf(a.response).includes('X-Request-Id') === (a.status === '413'))
            .map((a) => a.path),
        ).toEqual([]);
        const tooLarge = await api.post('/sync/push', { padding: 'x'.repeat(70_000_000) });
        expect([tooLarge.status, tooLarge.headers['x-request-id']]).toEqual([413, undefined]);
        // 429 and 503 say when to retry, whichever check refused; a 410 must reach the client every time.
        for (const { path, method, status, response } of answers) {
          if (status === '429' || (status === '503' && !path.startsWith('/health'))) {
            expect([path, method, status, headersOf(response)]).toEqual([
              path,
              method,
              status,
              expect.arrayContaining(['Retry-After']),
            ]);
          }
          if (status === '410') {
            expect([path, status, headersOf(response)]).toEqual([
              path,
              status,
              expect.arrayContaining(['Cache-Control']),
            ]);
          }
        }
        for (const [path, method] of [
          ['/sync/pull', 'get'],
          ['/sync/snapshot', 'get'],
          ['/sync/clients/{clientId}', 'delete'],
        ] as const) {
          expect([path, headersOf(doc.paths[path]?.[method]?.responses['200'] as Response)]).toEqual([
            path,
            expect.arrayContaining(['Cache-Control']),
          ]);
        }

        // The request limit per address counts the stream's and the health routes' requests too.
        expect(doc.paths['/sync/stream']?.get?.responses['429']?.description).toContain('THROTTLE_STREAM_PER_MINUTE');
        for (const path of ['/health', '/health/live', '/health/ready']) {
          expect([path, Object.keys(doc.paths[path]?.get?.responses ?? {})]).toEqual([
            path,
            expect.arrayContaining(['429']),
          ]);
        }

        // The health routes describe their own answers: the examples match what they answer.
        const example = (path: string, status: string) =>
          doc.paths[path]?.get?.responses[status]?.content?.['application/json']?.schema?.example;
        expect(example('/health/live', '200')).toEqual((await api.get('/health/live')).body);
        const ready = (await api.get<{ details: Record<string, unknown> }>('/health/ready')).body;
        expect(Object.keys((example('/health/ready', '200') as typeof ready).details).sort()).toEqual(
          Object.keys(ready.details).sort(),
        );
        expect(JSON.stringify(doc.paths['/health/ready'])).not.toContain('redis');
        // Terminus still keeps the health answers out of caches.
        expect((await api.get('/health/ready')).headers['cache-control']).toContain('no-store');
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
