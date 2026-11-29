import { randomUUID } from 'node:crypto';
import { asMutationId } from '@fieldsync/sync-core';
import type { Mutation, PullResponse, PushResponse } from '@fieldsync/sync-core';
import type { TestUser } from '../support/fixtures';
import { firstOf } from '@fieldsync/test-kit';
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
    await push(techNorth, [
      { id: asMutationId(1), name: 'ticket.create', args: { id: randomUUID(), siteId: south, title, description: '' } },
    ]);
    const { rowCount } = await ctx.db.query(`SELECT 1 FROM entities WHERE data->>'title' = $1`, [title]);
    expect(rowCount).toBe(0);
  });

  // F-08: the original checked the siteId the client sends, not the site of the stored row.
  it("does not change the status of another site's ticket by claiming an accessible siteId", async () => {
    const { north, ticketId, techNorth } = await southTicketAndNorthTech();
    await push(techNorth, [
      {
        id: asMutationId(1),
        name: 'ticket.setStatus',
        args: { id: ticketId, siteId: north, from: 'open', to: 'cancelled' },
      },
    ]);
    expect((await storedTicket(ticketId)).data.status).toBe('open');
  });

  it("does not add a part to another site's ticket by claiming an accessible siteId", async () => {
    const { north, ticketId, techNorth } = await southTicketAndNorthTech();
    const part = randomUUID();
    await push(techNorth, [
      {
        id: asMutationId(1),
        name: 'part.add',
        args: { id: part, ticketId, siteId: north, name: 'Seal', quantity: 1 },
      },
    ]);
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
