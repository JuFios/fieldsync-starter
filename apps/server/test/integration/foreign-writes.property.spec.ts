import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { asMutationId, MUTATORS } from '@fieldsync/sync-core';
import type { Mutation, MutationResult, PushResponse } from '@fieldsync/sync-core';
import { firstOf, precondition } from '@fieldsync/test-kit';
import type { TestUser } from '../support/fixtures';
import { describeWithDb, useIntegration } from '../support/integration';

/** The id-like arguments a mutator reads: rows (`id`, `ticketId`) and sites (`siteId`, `toSiteId`). */
const ID_FIELDS = ['id', 'ticketId', 'siteId', 'toSiteId'] as const;
type IdField = (typeof ID_FIELDS)[number];

/** What a row argument (`id`, `ticketId`) names: a row of the user's site, of another site, or nothing. */
const ROW_REFS = ['own ticket', 'own part', 'foreign ticket', 'foreign part', 'missing row'] as const;
/** What a site argument (`siteId`, `toSiteId`) names. */
const SITE_REFS = ['own site', 'foreign site', 'missing site'] as const;
type Ref = (typeof ROW_REFS)[number] | (typeof SITE_REFS)[number];

/**
 * Every mutator, with every id-like argument naming a row or site of the user's own site, of a site
 * the user cannot access, or nothing at all, in any combination: no combination writes to a site
 * the user cannot access, and replacing what names the other site by what names nothing changes no
 * answer (a row of another site is indistinguishable from a missing one).
 */
describeWithDb('writes naming rows and sites the user cannot access (property)', () => {
  const ctx = useIntegration();
  let own: string;
  let foreign: string;
  let admin: TestUser;
  let tech: TestUser;

  beforeAll(async () => {
    own = await ctx.fixtures.site('Own');
    foreign = await ctx.fixtures.site('Foreign');
    admin = await ctx.fixtures.admin();
    tech = await ctx.fixtures.technician(own);
  });

  const push = async (user: TestUser, mutations: Mutation[]): Promise<MutationResult[]> => {
    const res = await ctx.api.post<PushResponse>('/sync/push', { clientId: randomUUID(), mutations }, user.token);
    precondition(res.status === 201, `push answered ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.results;
  };

  /**
   * A fresh ticket with one part in each site, so every run starts from rows no earlier run changed,
   * and fresh ids naming nothing: for the missing row and site, and for what stands in for each row
   * and site of the other site when it is hidden.
   */
  async function rows() {
    const ids = {
      ownTicket: randomUUID(),
      ownPart: randomUUID(),
      foreignTicket: randomUUID(),
      foreignPart: randomUUID(),
      missingRow: randomUUID(),
      missingSite: randomUUID(),
      hidden: { ticket: randomUUID(), part: randomUUID(), site: randomUUID() },
    };
    const make = (ticket: string, part: string, site: string): Mutation[] => [
      { id: asMutationId(1), name: 'ticket.create', args: { id: ticket, siteId: site, title: 'T', description: '' } },
      {
        id: asMutationId(2),
        name: 'part.add',
        args: { id: part, ticketId: ticket, siteId: site, name: 'P', quantity: 5 },
      },
    ];
    const results = [
      ...(await push(admin, make(ids.ownTicket, ids.ownPart, own))),
      ...(await push(admin, make(ids.foreignTicket, ids.foreignPart, foreign))),
    ];
    precondition(
      results.every((r) => r.status === 'applied'),
      `fixture answered ${JSON.stringify(results)}`,
    );
    return ids;
  }

  /** Everything stored outside the user's site: rows and change log. */
  async function outside() {
    const entities = await ctx.db.query(
      `SELECT entity, id, site_id, data, deleted, version FROM entities WHERE site_id <> $1 ORDER BY entity, id`,
      [own],
    );
    const log = await ctx.db.query(
      `SELECT count(*)::int AS n, coalesce(max(version), 0)::text AS head FROM change_log WHERE site_id <> $1`,
      [own],
    );
    return { entities: entities.rows, log: log.rows[0] as unknown };
  }

  const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
  /**
   * A result without what differs between any two runs: the log version, and ids in the message (an
   * ID_CONFLICT names the id the client chose; no message names a row or site of the other site).
   */
  const shape = (r: MutationResult) => ({
    ...r,
    ...('version' in r ? { version: typeof r.version } : {}),
    ...('message' in r ? { message: r.message.replace(UUID, '<id>') } : {}),
  });

  const names = Object.keys(MUTATORS) as Array<Mutation['name']>;
  const mutation = fc.record({
    name: fc.constantFrom(...names),
    // Rows and sites are not mixed up: the sites of this file live across runs, so a run creating a
    // row under a site's id would leave a row that the next run's "site" names.
    refs: fc.record<Record<IdField, Ref>>({
      id: fc.constantFrom(...ROW_REFS),
      ticketId: fc.constantFrom(...ROW_REFS),
      siteId: fc.constantFrom(...SITE_REFS),
      toSiteId: fc.constantFrom(...SITE_REFS),
    }),
    from: fc.constantFrom('open', 'in_progress', 'done', 'cancelled'),
    to: fc.constantFrom('open', 'in_progress', 'done', 'cancelled'),
    delta: fc.integer({ min: -10, max: 10 }),
  });

  it('never writes to a site the user cannot access, and answers as if the other site did not exist', async () => {
    await fc.assert(
      fc.asyncProperty(mutation, async ({ name, refs, from, to, delta }) => {
        const first = await rows();
        const resolve = (ids: Awaited<ReturnType<typeof rows>>, ref: Ref, hide: boolean): string =>
          ({
            'own ticket': ids.ownTicket,
            'own part': ids.ownPart,
            'own site': own,
            'foreign ticket': hide ? ids.hidden.ticket : ids.foreignTicket,
            'foreign part': hide ? ids.hidden.part : ids.foreignPart,
            'foreign site': hide ? ids.hidden.site : foreign,
            'missing row': ids.missingRow,
            'missing site': ids.missingSite,
          })[ref];
        // The id of a row the mutation creates is the one exception: a taken id is ID_CONFLICT whoever
        // holds it (ids are random UUIDs chosen by the client), and that answer carries no data. So a
        // row of the other site there is not hidden: it is the other site's fresh row of the same kind.
        const creates = name === 'ticket.create' || name === 'part.add';
        const hides = (f: IdField) => !(creates && f === 'id');
        const value = (ids: Awaited<ReturnType<typeof rows>>, f: IdField, hide: boolean): string =>
          resolve(ids, refs[f], hide && hides(f));
        const args = (ids: Awaited<ReturnType<typeof rows>>, hide: boolean): Record<string, unknown> => ({
          ...Object.fromEntries(ID_FIELDS.map((f) => [f, value(ids, f, hide)])),
          title: 'Changed',
          description: '',
          name: 'P',
          quantity: 1,
          from,
          to,
          delta,
        });

        const before = await outside();
        const result = firstOf(await push(tech, [{ id: asMutationId(1), name, args: args(first, false) }]));
        expect(await outside()).toEqual(before);

        const named = ID_FIELDS.filter(hides).map((f) => refs[f]);
        if (!named.some((r) => r.startsWith('foreign'))) return;
        // On fresh rows of the same shape: the first push may have changed the user's own rows.
        const hidden = firstOf(await push(tech, [{ id: asMutationId(1), name, args: args(await rows(), true) }]));
        expect(shape(result)).toEqual(shape(hidden));
      }),
      { numRuns: 150 },
    );
  }, 120_000);
});
