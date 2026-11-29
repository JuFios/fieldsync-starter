import { randomUUID } from 'node:crypto';
import { asMutationId } from '@fieldsync/sync-core';
import type { Mutation, PullResponse, PushResponse } from '@fieldsync/sync-core';
import { precondition } from '@fieldsync/test-kit';
import type { TestUser } from '../support/fixtures';
import { describeWithDb, useIntegration } from '../support/integration';

/** `ticket.move` on Postgres: the ticket and its parts change site in one mutation (task 3.3.4). */
describeWithDb('moving a ticket to another site', () => {
  const ctx = useIntegration();

  const push = (user: TestUser, mutations: Mutation[], clientId: string = randomUUID()) =>
    ctx.api.post<PushResponse>('/sync/push', { clientId, mutations }, user.token);
  const m = (id: number, name: Mutation['name'], args: Record<string, unknown>): Mutation => ({
    id: asMutationId(id),
    name,
    args,
  });
  const pull = (user: TestUser, cursor = 0) =>
    ctx.api.get<PullResponse>(`/sync/pull?cursor=${cursor}&limit=500`, user.token);

  /** A North ticket with two parts, technicians of North, of South and of both. */
  async function world() {
    const north = await ctx.fixtures.site('North');
    const south = await ctx.fixtures.site('South');
    const both = await ctx.fixtures.technician(north, south);
    const ticket = randomUUID();
    const parts = [randomUUID(), randomUUID()].sort();
    const res = await push(both, [
      m(1, 'ticket.create', { id: ticket, siteId: north, title: 'Pump', description: '' }),
      ...parts.map((id, i) => m(i + 2, 'part.add', { id, ticketId: ticket, siteId: north, name: 'Seal', quantity: 1 })),
    ]);
    precondition(
      res.body.results.every((r) => r.status === 'applied'),
      `setup answered ${JSON.stringify(res.body)}`,
    );
    return {
      north,
      south,
      both,
      ticket,
      parts,
      techNorth: await ctx.fixtures.technician(north),
      techSouth: await ctx.fixtures.technician(south),
    };
  }

  const stored = async (ticket: string) =>
    (
      await ctx.db.query<{ entity: string; site_id: string; version: string }>(
        `SELECT entity, site_id, version FROM entities
          WHERE (entity = 'ticket' AND id = $1::uuid) OR (entity = 'part' AND data->>'ticketId' = $1::text)
          ORDER BY entity, id`,
        [ticket],
      )
    ).rows;

  it('moves the ticket and all its parts, and logs a deletion in the old site and a write in the new one', async () => {
    const w = await world();
    const head = Number((await pull(w.both)).body.head);
    const res = await push(w.both, [m(1, 'ticket.move', { id: w.ticket, siteId: w.north, toSiteId: w.south })]);
    expect(res.body.results).toEqual([{ id: 1, status: 'applied', version: head + 6 }]);

    const log = await ctx.db.query<{ version: string; site_id: string; entity: string; entity_id: string; op: string }>(
      `SELECT version, site_id, entity, entity_id, op FROM change_log WHERE version > $1 ORDER BY version`,
      [head],
    );
    // The ticket before its parts (lock order), each row deleted in North, then written in South.
    expect(log.rows.map((r) => [r.entity, r.entity_id, r.site_id, r.op])).toEqual([
      ['ticket', w.ticket, w.north, 'del'],
      ['ticket', w.ticket, w.south, 'put'],
      ['part', w.parts[0], w.north, 'del'],
      ['part', w.parts[0], w.south, 'put'],
      ['part', w.parts[1], w.north, 'del'],
      ['part', w.parts[1], w.south, 'put'],
    ]);
    // Every row is stamped with the version of its write in the new site, not of its deletion.
    expect(await stored(w.ticket)).toEqual([
      { entity: 'part', site_id: w.south, version: String(head + 4) },
      { entity: 'part', site_id: w.south, version: String(head + 6) },
      { entity: 'ticket', site_id: w.south, version: String(head + 2) },
    ]);
  });

  it('removes the rows from the old site and brings them to the new one, in pulls of each side', async () => {
    const w = await world();
    const northBefore = await pull(w.techNorth);
    const southBefore = await pull(w.techSouth);
    expect(northBefore.body.changes.map((c) => c.id).sort()).toEqual([...w.parts, w.ticket].sort());
    expect(southBefore.body.changes).toEqual([]);
    await push(w.both, [m(1, 'ticket.move', { id: w.ticket, siteId: w.north, toSiteId: w.south })]);

    const north = await pull(w.techNorth, northBefore.body.nextCursor);
    expect(north.body.changes.map((c) => [c.id, c.op, c.data])).toEqual(
      [w.ticket, ...w.parts].map((id) => [id, 'del', null]),
    );
    const south = await pull(w.techSouth, southBefore.body.nextCursor);
    expect(south.body.changes.map((c) => [c.id, c.op, c.siteId])).toEqual(
      [w.ticket, ...w.parts].map((id) => [id, 'put', w.south]),
    );
  });

  it('needs access to both sites: the target site is refused, the source ticket reads as missing', async () => {
    const w = await world();
    const toSouth = await push(w.techNorth, [
      m(1, 'ticket.move', { id: w.ticket, siteId: w.north, toSiteId: w.south }),
    ]);
    expect(toSouth.body.results).toEqual([
      { id: 1, status: 'rejected', code: 'FORBIDDEN', message: 'No access to this site' },
    ]);
    const fromNorth = await push(w.techSouth, [
      m(1, 'ticket.move', { id: w.ticket, siteId: w.north, toSiteId: w.south }),
    ]);
    const missing = await push(w.techSouth, [
      m(1, 'ticket.move', { id: randomUUID(), siteId: w.north, toSiteId: w.south }),
    ]);
    expect(fromNorth.body.results).toEqual(missing.body.results);
    expect(fromNorth.body.results[0]).toMatchObject({ status: 'rejected', code: 'NOT_FOUND' });
    expect((await stored(w.ticket)).map((r) => r.site_id)).toEqual([w.north, w.north, w.north]);
  });

  it('refuses a site that does not exist like a site the user cannot access', async () => {
    const w = await world();
    const admin = await ctx.fixtures.admin();
    const res = await push(admin, [m(1, 'ticket.move', { id: w.ticket, siteId: w.north, toSiteId: randomUUID() })]);
    expect(res.body.results[0]).toMatchObject({ status: 'rejected', code: 'FORBIDDEN' });
  });

  it('keeps every part with its ticket when parts are added and adjusted while it moves', async () => {
    for (let round = 0; round < 20; round += 1) {
      const w = await world();
      const added = randomUUID();
      const [moved, add, adjust] = await Promise.all([
        push(w.both, [m(1, 'ticket.move', { id: w.ticket, siteId: w.north, toSiteId: w.south })]),
        push(w.both, [
          m(1, 'part.add', { id: added, ticketId: w.ticket, siteId: w.north, name: 'Valve', quantity: 1 }),
        ]),
        push(w.both, [m(1, 'part.adjust', { id: w.parts[0], siteId: w.north, delta: 2 })]),
      ]);
      expect([moved, add, adjust].map((r) => r.body.results[0]?.status)).toEqual(['applied', 'applied', 'applied']);
      const rows = await ctx.db.query<{ id: string; site_id: string; quantity: number | null }>(
        `SELECT id, site_id, (data->>'quantity')::int AS quantity FROM entities
          WHERE (entity = 'ticket' AND id = $1::uuid) OR (entity = 'part' AND data->>'ticketId' = $1::text)`,
        [w.ticket],
      );
      expect(new Set(rows.rows.map((r) => r.site_id))).toEqual(new Set([w.south]));
      expect(rows.rows.find((r) => r.id === w.parts[0])?.quantity).toBe(3);
      expect(rows.rowCount).toBe(4);
    }
  });
});
