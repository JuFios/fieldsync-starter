import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { PROTOCOL_HEADER, PROTOCOL_VERSION, type PullResponse, type PushResponse } from '@fieldsync/sync-core';
import request from 'supertest';
import { describeWithDb, useIntegration } from '../support/integration';
import { firstOf } from '@fieldsync/test-kit';

/**
 * The shape of push bodies and pull query strings is checked before any handler code runs: a value
 * the server cannot use is a 400, never a silent default and never a 500 from the database.
 */
describeWithDb('request validation', () => {
  const ctx = useIntegration();

  async function tech() {
    return ctx.fixtures.technician(await ctx.fixtures.site());
  }

  // class-transformer threw on a nested object with a `constructor` key that is not a function: a 500.
  it('takes `a[b]` in a query string as a flat key, so a `constructor` in it is ignored, not a 500', async () => {
    const user = await tech();
    const statuses = [
      (await ctx.api.get('/sync/pull?cursor=0&x[constructor]=y', user.token)).status,
      (await ctx.api.get('/sync/snapshot?x[constructor]=y&__proto__[limit]=1', user.token)).status,
    ];
    expect(statuses).toEqual([200, 200]);
  });

  it('answers a body with a nested `constructor` key outside the mutation arguments with 400, not a 500', async () => {
    const user = await tech();
    const clientId = randomUUID();
    const bodies = [
      { clientId, mutations: [], x: { constructor: 'y' } },
      { clientId, mutations: [{ id: 1, name: 'ticket.create', args: {}, x: { constructor: 'y' } }] },
    ];
    const statuses = [];
    for (const body of bodies) statuses.push((await ctx.api.post('/sync/push', body, user.token)).status);
    expect(statuses).toEqual([400, 400]);
  });

  it('does not parse a form-encoded body: the API takes JSON only', async () => {
    const user = await tech();
    const res = await request(ctx.server.app.getHttpServer() as Server)
      .post('/sync/push')
      .set('authorization', `Bearer ${user.token}`)
      .set(PROTOCOL_HEADER, String(PROTOCOL_VERSION))
      .set('content-type', 'application/x-www-form-urlencoded')
      .send(`clientId=${randomUUID()}&mutations[0][id]=1&mutations[0][name]=ticket.create`);
    expect({ status: res.status, errors: (res.body as { errors?: string[] }).errors }).toEqual({
      status: 400,
      errors: expect.arrayContaining([expect.stringContaining('clientId')]) as unknown,
    });
  });

  describe('pull', () => {
    it.each([
      ['cursor=abc', 'not a number (read as 0, a full resync, before)'],
      ['cursor=-5', 'negative'],
      ['cursor=1e3', 'exponent notation'],
      ['cursor=1.5', 'a fraction (a database error before)'],
      ['cursor=9007199254740992', 'beyond the integers JSON numbers carry exactly'],
      ['cursor=99999999999999999999', 'beyond bigint (a database error before)'],
      ['cursor=', 'empty'],
      ['cursor=1&cursor=2', 'repeated'],
      ['limit=abc', 'not a number'],
      ['limit=1.5', 'a fraction (a database error before)'],
      ['limit=0', 'zero'],
      ['limit=501', 'above the page maximum'],
      ['clientId=not-a-uuid', 'a client id that is not a UUID'],
      [`clientId=${encodeURIComponent('bad\u0000id')}`, 'a client id Postgres cannot store (a database error before)'],
    ])('answers %s (%s) with 400', async (query) => {
      const res = await ctx.api.get(`/sync/pull?${query}`, (await tech()).token);
      expect({ query, status: res.status }).toEqual({ query, status: 400 });
    });

    it.each([['cursor=0'], ['limit=1'], ['limit=500'], [''], [`clientId=${randomUUID()}`]])(
      'accepts %j',
      async (query) => {
        const res = await ctx.api.get<PullResponse>(`/sync/pull?${query}`, (await tech()).token);
        expect({ query, status: res.status }).toEqual({ query, status: 200 });
      },
    );

    it('takes the largest cursor JSON carries exactly as a cursor: ahead of the log, it is a reset, not a bad request', async () => {
      const res = await ctx.api.get<{ code: string }>('/sync/pull?cursor=9007199254740991', (await tech()).token);
      expect({ status: res.status, code: res.body.code }).toEqual({ status: 410, code: 'RESET_REQUIRED' });
    });
  });

  describe('push', () => {
    const mutation = { id: 1, name: 'ticket.delete', args: {} };

    it.each([
      ['a client id that is not a UUID', { clientId: 'c', mutations: [] }],
      ['a client id Postgres cannot store', { clientId: 'bad\u0000id', mutations: [] }],
      [
        'a mutation id beyond the exact JSON integers',
        { clientId: randomUUID(), mutations: [{ ...mutation, id: 2 ** 53 }] },
      ],
      ['a mutation id given as a string', { clientId: randomUUID(), mutations: [{ ...mutation, id: '1' }] }],
      ['arguments given as an array', { clientId: randomUUID(), mutations: [{ ...mutation, args: [] }] }],
      ['a mutation that is not an object', { clientId: randomUUID(), mutations: [1] }],
      ['an empty list in place of a mutation', { clientId: randomUUID(), mutations: [[]] }],
      ['a list of mutations in place of a mutation', { clientId: randomUUID(), mutations: [[mutation]] }],
      ['more than 100 mutations', { clientId: randomUUID(), mutations: Array.from({ length: 101 }, () => mutation) }],
    ])('answers %s with 400', async (_case, body) => {
      const res = await ctx.api.post('/sync/push', body, (await tech()).token);
      expect(res.status).toBe(400);
    });

    it('keeps every argument of a mutation for the mutator, nested values included', async () => {
      const site = await ctx.fixtures.site();
      const user = await ctx.fixtures.technician(site);
      const id = randomUUID();
      const res = await ctx.api.post<PushResponse>(
        '/sync/push',
        {
          clientId: randomUUID(),
          mutations: [{ id: 1, name: 'ticket.create', args: { id, siteId: site, title: 'Pump', description: 'Leak' } }],
        },
        user.token,
      );
      expect(res.body.results).toEqual([{ id: 1, status: 'applied', version: expect.any(Number) }]);
      const { rows } = await ctx.db.query<{ data: { title: string; description: string } }>(
        `SELECT data FROM entities WHERE entity = 'ticket' AND id = $1`,
        [id],
      );
      expect(firstOf(rows).data).toMatchObject({ title: 'Pump', description: 'Leak' });
    });
  });
});
