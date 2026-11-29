import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { PROTOCOL_HEADER, PROTOCOL_VERSION, type Mutation } from '@fieldsync/sync-core';
import request from 'supertest';
import { RATE_LIMITS_OFF } from '../support/app';
import type { TestUser } from '../support/fixtures';
import { describeWithDb, useIntegration } from '../support/integration';

const createArgs = (siteId: string) => ({ id: randomUUID(), siteId, title: 'T', description: '' });

describeWithDb('request limits', () => {
  describe('per user', () => {
    const ctx = useIntegration({ ...RATE_LIMITS_OFF, THROTTLE_WRITE_PER_SECOND: '3', THROTTLE_READ_PER_SECOND: '4' });

    const push = (user: TestUser, clientId: string, id: number, siteId: string) =>
      ctx.api.post(
        '/sync/push',
        { clientId, mutations: [{ id, name: 'ticket.create', args: createArgs(siteId) }] },
        user.token,
      );

    it('answers a write over the burst limit with 429, a problem and Retry-After, and applies nothing', async () => {
      const site = await ctx.fixtures.site();
      const tech = await ctx.fixtures.technician(site);
      const clientId = randomUUID();
      const statuses = [];
      for (let id = 1; id <= 4; id += 1) statuses.push((await push(tech, clientId, id, site)).status);
      expect(statuses.slice(0, 3)).toEqual([201, 201, 201]);
      const refused = await push(tech, clientId, 4, site);
      expect(refused.status).toBe(429);
      expect(refused.headers['content-type']).toMatch(/^application\/problem\+json/);
      expect(refused.body).toMatchObject({ status: 429, code: 'TOO_MANY_REQUESTS' });
      expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      // The library's own header for named limits (Retry-After-burst) is not sent: no client reads it.
      expect(Object.keys(refused.headers).filter((h) => /^(retry-after-|x-ratelimit)/.test(h))).toEqual([]);
      const { rows } = await ctx.db.query(`SELECT last_mutation_id FROM clients WHERE client_id = $1`, [clientId]);
      expect(rows).toEqual([{ last_mutation_id: '3' }]);
    });

    it('counts each user and each group of routes on its own', async () => {
      const site = await ctx.fixtures.site();
      const [a, b] = [await ctx.fixtures.technician(site), await ctx.fixtures.technician(site)];
      const clientId = randomUUID();
      for (let id = 1; id <= 3; id += 1) await push(a, clientId, id, site);
      expect((await push(a, clientId, 4, site)).status).toBe(429);
      // Another user, and reads of the same user, are not affected.
      expect((await push(b, randomUUID(), 1, site)).status).toBe(201);
      expect((await ctx.api.get('/sync/pull?cursor=0&limit=1', a.token)).status).toBe(200);
    });

    it('lets the count recover once the window has passed', async () => {
      const site = await ctx.fixtures.site();
      const tech = await ctx.fixtures.technician(site);
      for (let i = 0; i < 4; i += 1) await ctx.api.get('/me', tech.token);
      const refused = await ctx.api.get('/me', tech.token);
      expect(refused.status).toBe(429);
      await new Promise((resolve) => setTimeout(resolve, Number(refused.headers['retry-after']) * 1000 + 50));
      expect((await ctx.api.get('/me', tech.token)).status).toBe(200);
    });
  });

  describe('per user and group of routes, over a minute', () => {
    // Per-minute windows, so that the counts cannot roll over while the test runs on a slow machine.
    const ctx = useIntegration({ ...RATE_LIMITS_OFF, THROTTLE_WRITE_PER_MINUTE: '3', THROTTLE_READ_PER_MINUTE: '4' });

    const push = (user: TestUser, clientId: string, id: number, siteId: string) =>
      ctx.api.post(
        '/sync/push',
        { clientId, mutations: [{ id, name: 'ticket.create', args: createArgs(siteId) }] },
        user.token,
      );

    it('counts every route of a group against one limit: pull, snapshot and /me share the reads, push and retiring the writes', async () => {
      const site = await ctx.fixtures.site();
      const tech = await ctx.fixtures.technician(site);
      const reads = [
        await ctx.api.get('/me', tech.token),
        await ctx.api.get('/sync/pull?cursor=0&limit=1', tech.token),
        await ctx.api.get('/sync/snapshot?limit=1', tech.token),
        await ctx.api.get('/me', tech.token),
        await ctx.api.get('/sync/pull?cursor=0&limit=1', tech.token),
      ];
      expect(reads.map((r) => r.status)).toEqual([200, 200, 200, 200, 429]);

      const other = await ctx.fixtures.technician(site);
      const clientId = randomUUID();
      const writes = [
        (await push(other, clientId, 1, site)).status,
        (await push(other, clientId, 2, site)).status,
        (await ctx.api.request('DELETE', `/sync/clients/${randomUUID()}`, { token: other.token })).status,
        (await ctx.api.request('DELETE', `/sync/clients/${randomUUID()}`, { token: other.token })).status,
      ];
      expect(writes).toEqual([201, 201, 200, 429]);
    });
  });

  describe('per address, before the token is checked', () => {
    const ctx = useIntegration({ ...RATE_LIMITS_OFF, THROTTLE_IP_PER_MINUTE: '5', TRUST_PROXY: 'loopback' });
    const get = (token: string, from: string) =>
      request(ctx.server.app.getHttpServer() as Server)
        .get('/me')
        .set(PROTOCOL_HEADER, String(PROTOCOL_VERSION))
        .set('authorization', `Bearer ${token}`)
        .set('x-forwarded-for', from);

    it('answers guessed tokens over the limit with 429 instead of looking them up, and counts each address', async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 6; i += 1) statuses.push((await get(`guess-${i}`, '203.0.113.7')).status);
      expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
      // The address comes from the trusted proxy's header: another client is not affected.
      expect((await get('guess', '203.0.113.8')).status).toBe(401);
    });

    it("counts the address's requests on every route against one limit", async () => {
      const tech = await ctx.fixtures.technician(await ctx.fixtures.site());
      const at = (path: string) =>
        request(ctx.server.app.getHttpServer() as Server)
          .get(path)
          .set(PROTOCOL_HEADER, String(PROTOCOL_VERSION))
          .set('authorization', `Bearer ${tech.token}`)
          .set('x-forwarded-for', '198.51.100.20');
      const statuses: number[] = [];
      for (const path of ['/me', '/sync/pull?cursor=0', '/sync/snapshot', '/me', '/sync/pull?cursor=0', '/me']) {
        statuses.push((await at(path)).status);
      }
      expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    });

    it('counts a request to a public route once', async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 6; i += 1) {
        const res = await request(ctx.server.app.getHttpServer() as Server)
          .get('/health')
          .set('x-forwarded-for', '198.51.100.30');
        statuses.push(res.status);
      }
      expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    });

    it('counts signed-in requests of the address too', async () => {
      const tech = await ctx.fixtures.technician(await ctx.fixtures.site());
      const statuses: number[] = [];
      for (let i = 0; i < 6; i += 1) statuses.push((await get(tech.token, '198.51.100.9')).status);
      expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    });
  });

  describe('with the default limits', () => {
    const ctx = useIntegration();

    it('lets a client back from a long time offline push 2000 mutations and read a large snapshot without 429', async () => {
      const site = await ctx.fixtures.site();
      const tech = await ctx.fixtures.technician(site);
      const clientId = randomUUID();
      for (let batch = 0; batch < 20; batch += 1) {
        const mutations: Mutation[] = Array.from({ length: 100 }, (_, i) => ({
          id: (batch * 100 + i + 1) as Mutation['id'],
          name: 'ticket.create',
          args: createArgs(site),
        }));
        const res = await ctx.api.post('/sync/push', { clientId, mutations }, tech.token);
        expect(res.status).toBe(201);
      }
      // 2000 rows in pages of 50: 40 page requests one after another, as fast as they are answered.
      let res = await ctx.api.get<{ watermark: number; next: { siteId: string; entity: string; id: string } | null }>(
        '/sync/snapshot?limit=50',
        tech.token,
      );
      for (let pages = 1; res.body.next; pages += 1) {
        expect(res.status).toBe(200);
        const { siteId, entity, id } = res.body.next;
        res = await ctx.api.get(
          `/sync/snapshot?limit=50&watermark=${res.body.watermark}&afterSite=${siteId}&afterEntity=${entity}&afterId=${id}`,
          tech.token,
        );
        expect(pages).toBeLessThan(41);
      }
      expect(res.status).toBe(200);
    }, 120_000);
  });
});
