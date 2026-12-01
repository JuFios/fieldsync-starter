import { randomUUID } from 'node:crypto';
import { asMutationId } from '@fieldsync/sync-core';
import type { Mutation, PullResponse, PushResponse } from '@fieldsync/sync-core';
import type { TestUser } from '../support/fixtures';
import { firstOf, precondition } from '@fieldsync/test-kit';
import { describeWithDb, useIntegration } from '../support/integration';

describeWithDb('write access is checked against the stored data', () => {
  const ctx = useIntegration();

  const push = (user: TestUser, mutations: Mutation[]) =>
    ctx.api.post<PushResponse>('/sync/push', { clientId: randomUUID(), mutations }, user.token);

  /** A South ticket created by an admin, and a technician who can access North only. */
  async function southTicketAndNorthTech() {
    const north = await ctx.fixtures.site('North');
    const south = await ctx.fixtures.site('South');
    const admin = await ctx.fixtures.admin();
    const title = `South ${randomUUID()}`;
    await push(admin, [
      { id: asMutationId(1), name: 'ticket.create', args: { id: randomUUID(), siteId: south, title, description: '' } },
    ]);
    const pulled = await ctx.api.get<PullResponse>('/sync/pull?cursor=0&limit=500', admin.token);
    const ticket = pulled.body.changes.find((c) => c.data?.title === title);
    if (!ticket) throw new Error('fixture ticket was not created');
    return { north, south, ticketId: ticket.id, techNorth: await ctx.fixtures.technician(north) };
  }

  /**
   * The push was answered (201) with the mutation rejected: a refusal, not a failure of the request.
   * Without this, a push that failed with 500 would leave the rows unchanged as well and pass.
   */
  function expectRejected(res: { status: number; body: PushResponse }) {
    expect({ status: res.status, result: res.body.results?.[0]?.status }).toEqual({ status: 201, result: 'rejected' });
  }

  async function storedTicket(id: string) {
    const { rows } = await ctx.db.query<{ data: { status: string }; site_id: string }>(
      `SELECT data, site_id FROM entities WHERE entity = 'ticket' AND id = $1`,
      [id],
    );
    return firstOf(rows, `ticket ${id}`);
  }

  it('does not write a ticket for a site the user names but cannot access', async () => {
    const north = await ctx.fixtures.site('North');
    const south = await ctx.fixtures.site('South');
    const techNorth = await ctx.fixtures.technician(north);
    const title = `Forbidden ${randomUUID()}`;
    const res = await push(techNorth, [
      { id: asMutationId(1), name: 'ticket.create', args: { id: randomUUID(), siteId: south, title, description: '' } },
    ]);
    expectRejected(res);
    const { rowCount } = await ctx.db.query(`SELECT 1 FROM entities WHERE data->>'title' = $1`, [title]);
    expect(rowCount).toBe(0);
  });

  // F-08: the original checked the siteId the client sends, not the site of the stored row.
  it("does not change the status of another site's ticket by claiming an accessible siteId", async () => {
    const { north, ticketId, techNorth } = await southTicketAndNorthTech();
    const res = await push(techNorth, [
      {
        id: asMutationId(1),
        name: 'ticket.setStatus',
        args: { id: ticketId, siteId: north, from: 'open', to: 'cancelled' },
      },
    ]);
    expectRejected(res);
    expect((await storedTicket(ticketId)).data.status).toBe('open');
  });

  it("does not add a part to another site's ticket by claiming an accessible siteId", async () => {
    const { north, ticketId, techNorth } = await southTicketAndNorthTech();
    const part = randomUUID();
    const res = await push(techNorth, [
      {
        id: asMutationId(1),
        name: 'part.add',
        args: { id: part, ticketId, siteId: north, name: 'Seal', quantity: 1 },
      },
    ]);
    expectRejected(res);
    const { rowCount } = await ctx.db.query(`SELECT 1 FROM entities WHERE entity = 'part' AND id = $1`, [part]);
    expect(rowCount).toBe(0);
  });

  /** A South ticket with one part, and a technician who can access North only. */
  async function southTicketWithPart() {
    const fixture = await southTicketAndNorthTech();
    const admin = await ctx.fixtures.admin();
    const partId = randomUUID();
    await push(admin, [
      {
        id: asMutationId(1),
        name: 'part.add',
        args: { id: partId, ticketId: fixture.ticketId, siteId: fixture.south, name: 'Seal', quantity: 2 },
      },
    ]);
    return { ...fixture, partId };
  }

  async function storedRows(ticketId: string, partId: string) {
    const { rows } = await ctx.db.query<{ entity: string; id: string; data: unknown; deleted: boolean }>(
      `SELECT entity, id, data, deleted FROM entities
        WHERE (entity = 'ticket' AND id = $1::uuid) OR (entity = 'part' AND (data->>'ticketId' = $1::text OR id = $2::uuid))
        ORDER BY entity, id`,
      [ticketId, partId],
    );
    return rows;
  }

  // The same defect (F-08) through every mutator that changes an existing row: the claimed siteId
  // passes the check, and the mutator writes the stored row of the other site.
  it.each([
    ['ticket.update', (t: string, _p: string, north: string) => ({ id: t, siteId: north, title: 'Changed' })],
    ['ticket.delete', (t: string, _p: string, north: string) => ({ id: t, siteId: north })],
    ['part.adjust', (_t: string, p: string, north: string) => ({ id: p, siteId: north, delta: 5 })],
  ] as const)("does not let %s change another site's rows by claiming an accessible siteId", async (name, args) => {
    const { north, ticketId, partId, techNorth } = await southTicketWithPart();
    const before = await storedRows(ticketId, partId);
    const res = await push(techNorth, [{ id: asMutationId(1), name, args: args(ticketId, partId, north) }]);
    expect(await storedRows(ticketId, partId)).toEqual(before);
    // Answered as for rows that do not exist (deleting a missing ticket changes nothing and applies).
    const missing = await push(techNorth, [
      { id: asMutationId(1), name, args: args(randomUUID(), randomUUID(), north) },
    ]);
    // Both answered (a push failing with 500 twice would compare equal too), with one result each.
    expect([res.status, missing.status]).toEqual([201, 201]);
    expect(res.body.results).toHaveLength(1);
    expect(res.body.results).toEqual(missing.body.results);
  });

  it("answers a mutation of another site's ticket exactly like one of a ticket that does not exist", async () => {
    const { north, ticketId, techNorth } = await southTicketAndNorthTech();
    const statusChange = (id: string): Mutation => ({
      id: asMutationId(1),
      name: 'ticket.setStatus',
      args: { id, siteId: north, from: 'done', to: 'open' },
    });
    const foreign = await push(techNorth, [statusChange(ticketId)]);
    const missing = await push(techNorth, [statusChange(randomUUID())]);
    // Otherwise the rejection's details (the current status, the allowed steps) tell the other site's data.
    expect(foreign.body.results).toEqual(missing.body.results);
    expect(foreign.body.results[0]).toEqual({
      id: 1,
      status: 'rejected',
      code: 'NOT_FOUND',
      message: expect.any(String),
    });
  });
});

/**
 * Task 3.3.4 for copies of a handled mutation: a rejection's message and details can show the data
 * of the site the mutator saw (here a field's current value), and a copy is answered from what was
 * stored. It must not show that data to a user who has since lost access to the site.
 */
describeWithDb('a copy of a rejected mutation after access changed', () => {
  const ctx = useIntegration();

  const push = (user: TestUser, clientId: string, mutations: Mutation[]) =>
    ctx.api.post<PushResponse>('/sync/push', { clientId, mutations }, user.token);
  const setAccess = async (user: TestUser, sites: string[]) => {
    await ctx.db.query(`DELETE FROM user_sites WHERE user_id = $1`, [user.id]);
    for (const site of sites) {
      await ctx.db.query(`INSERT INTO user_sites (user_id, site_id) VALUES ($1, $2)`, [user.id, site]);
    }
  };

  /** A technician's edit rejected with FIELD_CONFLICT: the admin renamed the ticket to `secret` first. */
  async function conflictingEdit() {
    const site = await ctx.fixtures.site();
    const admin = await ctx.fixtures.admin();
    const tech = await ctx.fixtures.technician(site);
    const id = randomUUID();
    const secret = `renamed ${randomUUID()}`;
    const adminClient = randomUUID();
    await push(admin, adminClient, [
      { id: asMutationId(1), name: 'ticket.create', args: { id, siteId: site, title: 'Pump', description: '' } },
      { id: asMutationId(2), name: 'ticket.update', args: { id, siteId: site, title: secret } },
    ]);
    const edit: Mutation = {
      id: asMutationId(1),
      name: 'ticket.update',
      args: { id, siteId: site, title: 'Pump, checked', base: { title: 'Pump' } },
    };
    const clientId = randomUUID();
    const first = await push(tech, clientId, [edit]);
    expect(firstOf(first.body.results)).toMatchObject({ status: 'rejected', code: 'FIELD_CONFLICT' });
    expect(JSON.stringify(first.body)).toContain(secret);
    return { site, tech, edit, clientId, adminClient, secret, first: firstOf(first.body.results) };
  }

  it('answers it in full while the user still has access', async () => {
    const { tech, edit, clientId, first } = await conflictingEdit();
    const copy = await push(tech, clientId, [edit]);
    expect(copy.body.results).toEqual([first]);
  });

  it('answers it with the code alone once the user lost access to the site', async () => {
    const { tech, edit, clientId, secret } = await conflictingEdit();
    await setAccess(tech, []);

    const copy = await push(tech, clientId, [edit]);

    expect(copy.status).toBe(201);
    expect(copy.body.results).toEqual([
      { id: 1, status: 'rejected', code: 'FIELD_CONFLICT', message: expect.stringContaining('no longer have access') },
    ]);
    expect(JSON.stringify(copy.body)).not.toContain(secret);
  });

  /**
   * Every code whose details show stored data, set up by an admin's rows in one site and a
   * technician's mutation that the server rejects with that code.
   */
  const DETAILED: ReadonlyArray<
    [string, (site: string) => { rows: Array<Omit<Mutation, 'id'>>; mutation: Omit<Mutation, 'id'> }]
  > = [
    [
      'STATUS_CONFLICT',
      (site) => {
        const id = randomUUID();
        return {
          rows: [
            { name: 'ticket.create', args: { id, siteId: site, title: 'Pump', description: '' } },
            { name: 'ticket.setStatus', args: { id, siteId: site, from: 'open', to: 'in_progress' } },
          ],
          mutation: { name: 'ticket.setStatus', args: { id, siteId: site, from: 'open', to: 'cancelled' } },
        };
      },
    ],
    ...(
      [
        ['NEGATIVE_QUANTITY', 2, -5],
        ['QUANTITY_TOO_LARGE', 999, 5],
      ] as const
    ).map(([code, quantity, delta]): (typeof DETAILED)[number] => [
      code,
      (site) => {
        const ticket = randomUUID();
        const part = randomUUID();
        return {
          rows: [
            { name: 'ticket.create', args: { id: ticket, siteId: site, title: 'Pump', description: '' } },
            { name: 'part.add', args: { id: part, ticketId: ticket, siteId: site, name: 'Seal', quantity } },
          ],
          mutation: { name: 'part.adjust', args: { id: part, siteId: site, delta } },
        };
      },
    ]),
  ];

  it.each(DETAILED)('withholds the details of a %s from a copy once the site is revoked', async (code, setUp) => {
    const site = await ctx.fixtures.site();
    const admin = await ctx.fixtures.admin();
    const tech = await ctx.fixtures.technician(site);
    const { rows, mutation } = setUp(site);
    const created = await push(
      admin,
      randomUUID(),
      rows.map((m, i) => ({ ...m, id: asMutationId(i + 1) })),
    );
    precondition(
      created.body.results.every((r) => r.status === 'applied'),
      `setup answered ${JSON.stringify(created.body)}`,
    );
    const clientId = randomUUID();
    const sent: Mutation = { ...mutation, id: asMutationId(1) };
    const first = firstOf((await push(tech, clientId, [sent])).body.results);
    precondition(
      first.status === 'rejected' && first.code === code && first.details !== undefined,
      `first answered ${JSON.stringify(first)}`,
    );

    await setAccess(tech, []);
    const copy = firstOf((await push(tech, clientId, [sent])).body.results);
    expect(copy).toEqual({
      id: 1,
      status: 'rejected',
      code,
      message: expect.stringContaining('no longer have access'),
    });
  });

  it('answers it in full again once access is granted again', async () => {
    const { site, tech, edit, clientId, first } = await conflictingEdit();
    await setAccess(tech, []);
    await setAccess(tech, [site]);
    expect((await push(tech, clientId, [edit])).body.results).toEqual([first]);
  });

  it('answers with the code alone a rejection stored before the sites it showed were recorded', async () => {
    const { tech, edit, clientId, secret } = await conflictingEdit();
    await ctx.db.query(`UPDATE mutation_results SET sites = NULL WHERE client_id = $1`, [clientId]);
    const copy = await push(tech, clientId, [edit]);
    expect(firstOf(copy.body.results)).toMatchObject({ status: 'rejected', code: 'FIELD_CONFLICT' });
    expect(JSON.stringify(copy.body)).not.toContain(secret);
  });

  it('answers in full, whatever the access, a rejection that showed no stored row', async () => {
    const site = await ctx.fixtures.site();
    const tech = await ctx.fixtures.technician(site);
    const clientId = randomUUID();
    const missing: Mutation = {
      id: asMutationId(1),
      name: 'ticket.setStatus',
      args: { id: randomUUID(), siteId: site, from: 'open', to: 'in_progress' },
    };
    const first = firstOf((await push(tech, clientId, [missing])).body.results);
    await setAccess(tech, []);
    expect((await push(tech, clientId, [missing])).body.results).toEqual([first]);
  });

  it('records the sites of the rows the mutator saw with the rejection, and none with an application', async () => {
    const { site, clientId, adminClient } = await conflictingEdit();
    const { rows } = await ctx.db.query<{ client_id: string; status: string; sites: string[] | null }>(
      `SELECT client_id, status, sites FROM mutation_results WHERE client_id = ANY($1) ORDER BY client_id, mutation_id`,
      [[clientId, adminClient]],
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        { client_id: clientId, status: 'rejected', sites: [site] },
        { client_id: adminClient, status: 'applied', sites: null },
        { client_id: adminClient, status: 'applied', sites: null },
      ]),
    );
    expect(rows).toHaveLength(3);
  });
});
