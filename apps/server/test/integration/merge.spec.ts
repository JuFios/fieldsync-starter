import { randomUUID } from 'node:crypto';
import { asMutationId } from '@fieldsync/sync-core';
import type { Mutation, PushResponse } from '@fieldsync/sync-core';
import { firstOf, precondition } from '@fieldsync/test-kit';
import type { TestUser } from '../support/fixtures';
import { describeWithDb, useIntegration } from '../support/integration';

/**
 * Two technicians edit the same ticket offline and sync later. An edit names only the fields the
 * user changed and the value each had on the user's screen (its base).
 */
describeWithDb('merging concurrent edits of a ticket', () => {
  const ctx = useIntegration();

  const push = (user: TestUser, mutations: Mutation[]) =>
    ctx.api.post<PushResponse>('/sync/push', { clientId: randomUUID(), mutations }, user.token);

  async function ticket(): Promise<{ id: string; site: string; tech: TestUser }> {
    const site = await ctx.fixtures.site();
    const tech = await ctx.fixtures.technician(site);
    const id = randomUUID();
    const res = await push(tech, [
      { id: asMutationId(1), name: 'ticket.create', args: { id, siteId: site, title: 'Pump', description: 'Leaks' } },
    ]);
    precondition(res.body.results?.[0]?.status === 'applied', `create answered ${JSON.stringify(res.body)}`);
    return { id, site, tech };
  }

  async function stored(id: string): Promise<{ title: string; description: string }> {
    const { rows } = await ctx.db.query<{ data: { title: string; description: string } }>(
      `SELECT data FROM entities WHERE entity = 'ticket' AND id = $1`,
      [id],
    );
    return { title: firstOf(rows).data.title, description: firstOf(rows).data.description };
  }

  const update = (args: Record<string, unknown>): Mutation => ({ id: asMutationId(1), name: 'ticket.update', args });

  it('keeps the edits of different fields made by two clients', async () => {
    const { id, site, tech } = await ticket();
    const a = await push(tech, [update({ id, siteId: site, title: 'Pump 2', base: { title: 'Pump' } })]);
    const b = await push(tech, [
      update({ id, siteId: site, description: 'Leaks at the seal', base: { description: 'Leaks' } }),
    ]);
    expect([a.body.results?.[0]?.status, b.body.results?.[0]?.status]).toEqual(['applied', 'applied']);
    expect(await stored(id)).toEqual({ title: 'Pump 2', description: 'Leaks at the seal' });
  });

  it('rejects an edit of a field another client changed since, with both values', async () => {
    const { id, site, tech } = await ticket();
    await push(tech, [update({ id, siteId: site, title: 'Pump 2', base: { title: 'Pump' } })]);
    const late = await push(tech, [update({ id, siteId: site, title: 'Main pump', base: { title: 'Pump' } })]);
    expect(late.body.results).toEqual([
      {
        id: 1,
        status: 'rejected',
        code: 'FIELD_CONFLICT',
        message: 'title was changed by someone else',
        details: { fields: [{ field: 'title', current: 'Pump 2', yours: 'Main pump' }] },
      },
    ]);
    expect(await stored(id)).toEqual({ title: 'Pump 2', description: 'Leaks' });
  });

  const logOf = async (id: string) =>
    (await ctx.db.query(`SELECT 1 FROM change_log WHERE entity = 'ticket' AND entity_id = $1`, [id])).rowCount;

  it('applies the same status change by two clients once, without a conflict for the second', async () => {
    const { id, site, tech } = await ticket();
    const start: Mutation = {
      id: asMutationId(1),
      name: 'ticket.setStatus',
      args: { id, siteId: site, from: 'open', to: 'in_progress' },
    };
    const first = await push(tech, [start]);
    const entries = await logOf(id);
    const second = await push(tech, [start]);
    // The second finds the ticket where it wanted it: applied, with nothing to write or wait for.
    expect([first.body.results?.[0], second.body.results?.[0]]).toEqual([
      { id: 1, status: 'applied', version: expect.any(Number) as number },
      { id: 1, status: 'applied' },
    ]);
    expect(await logOf(id)).toBe(entries);
  });

  it('writes nothing for an edit to the stored values or an adjustment by zero', async () => {
    const { id, site, tech } = await ticket();
    const part = randomUUID();
    await push(tech, [
      {
        id: asMutationId(1),
        name: 'part.add',
        args: { id: part, ticketId: id, siteId: site, name: 'Seal', quantity: 2 },
      },
    ]);
    const { rows: before } = await ctx.db.query(`SELECT count(*)::int AS n FROM change_log`);
    const res = await push(tech, [
      update({ id, siteId: site, title: 'Pump', base: { title: 'Pump' } }),
      { id: asMutationId(2), name: 'part.adjust', args: { id: part, siteId: site, delta: 0 } },
    ]);
    expect(res.body.results).toEqual([
      { id: 1, status: 'applied' },
      { id: 2, status: 'applied' },
    ]);
    expect((await ctx.db.query(`SELECT count(*)::int AS n FROM change_log`)).rows).toEqual(before);
  });
});
