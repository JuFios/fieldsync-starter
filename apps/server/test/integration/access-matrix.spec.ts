import { randomBytes, randomUUID } from 'node:crypto';
import { asMutationId } from '@fieldsync/sync-core';
import type { Mutation, MutationResult, PullResponse, PushResponse, SnapshotPage } from '@fieldsync/sync-core';
import { firstOf, precondition } from '@fieldsync/test-kit';
import type { TestUser } from '../support/fixtures';
import { describeWithDb, useIntegration } from '../support/integration';
import { eventually, listenOnLoopback, openStream } from '../support/stream';

/**
 * Every path that reads or writes site data, for every kind of user, against an accessible site, a
 * site of others and a site that does not exist (task 3.3.4: "only the data of accessible sites, on
 * every path"). Each row of the tables below is one expectation; a path or a role missing here is a
 * gap in the access tests. Copies of handled mutations, whose answer depends on the access when the
 * copy arrives, are in `write-access.spec.ts`.
 */
describeWithDb('access matrix: path × role × site', () => {
  const ctx = useIntegration({ STREAM_HEARTBEAT_MS: '1000' });

  type RoleName =
    'admin' | 'technician of one site' | 'technician of two sites' | 'technician without sites' | 'revoked technician';
  const ROLES: readonly RoleName[] = [
    'admin',
    'technician of one site',
    'technician of two sites',
    'technician without sites',
    'revoked technician',
  ];

  let north: string;
  let south: string;
  /** Accessible to admins only. */
  let west: string;
  const users = {} as Record<RoleName, TestUser>;
  let admin: TestUser;

  /** The sites each role can access, sorted as the server lists them. */
  const accessible = (role: RoleName): string[] =>
    ({
      admin: [north, south, west],
      'technician of one site': [north],
      'technician of two sites': [north, south],
      'technician without sites': [],
      'revoked technician': [],
    })[role].sort();
  /** A site the role cannot access, or undefined for an admin (who can access every site). */
  const foreignSite = (role: RoleName): string | undefined => (role === 'admin' ? undefined : west);

  const push = (user: TestUser, mutations: Mutation[], clientId: string = randomUUID()) =>
    ctx.api.post<PushResponse>('/sync/push', { clientId, mutations }, user.token);
  const one = async (
    user: TestUser,
    name: Mutation['name'],
    args: Record<string, unknown>,
  ): Promise<MutationResult> => {
    const res = await push(user, [{ id: asMutationId(1), name, args }]);
    precondition(res.status === 201, `${name} answered ${res.status} ${JSON.stringify(res.body)}`);
    return firstOf(res.body.results, `the result of ${name}`);
  };

  /** A fresh ticket with one part in `site`, written by an admin, so no test depends on another's rows. */
  async function ticketWithPart(site: string): Promise<{ ticketId: string; partId: string }> {
    const ticketId = randomUUID();
    const partId = randomUUID();
    const res = await push(admin, [
      {
        id: asMutationId(1),
        name: 'ticket.create',
        args: { id: ticketId, siteId: site, title: 'Pump', description: '' },
      },
      {
        id: asMutationId(2),
        name: 'part.add',
        args: { id: partId, ticketId, siteId: site, name: 'Seal', quantity: 2 },
      },
    ]);
    precondition(
      res.body.results?.every((r) => r.status === 'applied') === true,
      `fixture answered ${JSON.stringify(res.body)}`,
    );
    return { ticketId, partId };
  }

  /** Everything stored for one site: its rows and its part of the change log. */
  async function siteState(site: string) {
    const rows = await ctx.db.query(
      `SELECT entity, id, data, deleted, version FROM entities WHERE site_id = $1 ORDER BY entity, id`,
      [site],
    );
    const log = await ctx.db.query(
      `SELECT count(*)::int AS n, coalesce(max(version), 0)::text AS head FROM change_log WHERE site_id = $1`,
      [site],
    );
    return { rows: rows.rows, log: log.rows[0] as unknown };
  }

  beforeAll(async () => {
    north = await ctx.fixtures.site('North');
    south = await ctx.fixtures.site('South');
    west = await ctx.fixtures.site('West');
    admin = await ctx.fixtures.admin();
    users.admin = admin;
    users['technician of one site'] = await ctx.fixtures.technician(north);
    users['technician of two sites'] = await ctx.fixtures.technician(north, south);
    users['technician without sites'] = await ctx.fixtures.technician();
    const revoked = await ctx.fixtures.technician(north);
    await ctx.db.query(`DELETE FROM user_sites WHERE user_id = $1`, [revoked.id]);
    users['revoked technician'] = revoked;
    for (const site of [north, south, west]) await ticketWithPart(site);
  });

  describe('reads', () => {
    it.each(ROLES)('pull from cursor 0 lists the sites of the %s and holds changes of exactly those', async (role) => {
      const res = await ctx.api.get<PullResponse>('/sync/pull?cursor=0&limit=500', users[role].token);
      expect(res.status).toBe(200);
      precondition(!res.body.hasMore, 'the fixture fits on one page');
      expect(res.body.sites).toEqual(accessible(role));
      expect([...new Set(res.body.changes.map((c) => c.siteId))].sort()).toEqual(accessible(role));
    });

    it.each(ROLES)('an incremental pull of the %s holds changes of its sites only', async (role) => {
      const first = await ctx.api.get<PullResponse>('/sync/pull?cursor=0&limit=500', users[role].token);
      for (const site of [north, south, west]) await ticketWithPart(site);
      const next = await ctx.api.get<PullResponse>(`/sync/pull?cursor=${first.body.head}&limit=500`, users[role].token);
      expect(next.status).toBe(200);
      expect(next.body.sites).toEqual(accessible(role));
      expect([...new Set(next.body.changes.map((c) => c.siteId))].sort()).toEqual(accessible(role));
    });

    /** Every row of a whole snapshot (all its pages), and the sites its pages list. */
    async function wholeSnapshot(user: TestUser, sites?: string[]) {
      const filter = sites === undefined ? '' : `&sites=${sites.join(',')}`;
      const rows: SnapshotPage['rows'] = [];
      const listed = new Set<string>();
      let page = await ctx.api.get<SnapshotPage>(`/sync/snapshot?limit=2${filter}`, user.token);
      for (;;) {
        expect(page.status).toBe(200);
        rows.push(...page.body.rows);
        listed.add(JSON.stringify(page.body.sites));
        const next = page.body.next;
        if (next === null) break;
        page = await ctx.api.get<SnapshotPage>(
          `/sync/snapshot?limit=2&watermark=${page.body.watermark}&afterSite=${next.siteId}` +
            `&afterEntity=${next.entity}&afterId=${next.id}${filter}`,
          user.token,
        );
      }
      return { siteIds: [...new Set(rows.map((r) => r.siteId))].sort(), listed: [...listed] };
    }

    it.each(ROLES)(
      'a whole snapshot of the %s holds rows of its sites only, and every page lists them',
      async (role) => {
        const { siteIds, listed } = await wholeSnapshot(users[role]);
        expect(siteIds).toEqual(accessible(role));
        expect(listed).toEqual([JSON.stringify(accessible(role))]);
      },
    );

    it.each(ROLES)(
      'a snapshot of named sites gives the %s rows of the accessible ones among them only',
      async (role) => {
        const missing = randomUUID();
        const { siteIds } = await wholeSnapshot(users[role], [north, west, missing]);
        expect(siteIds).toEqual(accessible(role).filter((s) => s === north || s === west));
      },
    );

    it.each(ROLES)('/me of the %s lists exactly its sites', async (role) => {
      const res = await ctx.api.get<{ id: string; role: string; sites: Array<{ id: string }> }>(
        '/me',
        users[role].token,
      );
      expect(res.status).toBe(200);
      expect({ id: res.body.id, sites: res.body.sites.map((s) => s.id).sort() }).toEqual({
        id: users[role].id,
        sites: accessible(role),
      });
    });

    it.each(ROLES)('the event stream of the %s pokes for changes of its sites only', async (role) => {
      const port = await listenOnLoopback(ctx.server.app);
      const stream = await openStream(port, { authorization: `Bearer ${users[role].token}` });
      try {
        expect(stream.status).toBe(200);
        expect(await eventually(() => stream.text().includes('event: ready'), 3_000)).toBe(true);
        const pokes = () =>
          stream
            .text()
            .split('\n')
            .filter((line) => line === 'event: poke').length;
        for (const site of [north, south, west]) {
          const before = pokes();
          await ticketWithPart(site);
          if (accessible(role).includes(site)) {
            expect(await eventually(() => pokes() > before, 2_000)).toBe(true);
            // A change can end in a second, merged poke: let it come before the next site's change.
            await new Promise((resolve) => setTimeout(resolve, 600));
          } else {
            // Pokes are merged within 250 ms: past that, none came for this change.
            await new Promise((resolve) => setTimeout(resolve, 600));
            expect(pokes()).toBe(before);
          }
        }
      } finally {
        stream.close();
      }
    });
  });

  describe('writes', () => {
    type Target = 'accessible' | 'foreign' | 'missing';
    /** Mutators that change a stored row, with the arguments naming that row (and its site as the client saw it). */
    const ROW_MUTATORS: ReadonlyArray<
      [Mutation['name'], (row: { ticketId: string; partId: string; site: string }) => Record<string, unknown>]
    > = [
      ['ticket.update', (r) => ({ id: r.ticketId, siteId: r.site, title: 'Changed' })],
      ['ticket.setStatus', (r) => ({ id: r.ticketId, siteId: r.site, from: 'open', to: 'in_progress' })],
      ['ticket.delete', (r) => ({ id: r.ticketId, siteId: r.site })],
      ['part.add', (r) => ({ id: randomUUID(), ticketId: r.ticketId, siteId: r.site, name: 'Valve', quantity: 1 })],
      ['part.adjust', (r) => ({ id: r.partId, siteId: r.site, delta: 3 })],
    ];

    /** The cases a role has: an accessible site needs one, a foreign site needs a role that is not admin. */
    function cases<T>(make: (role: RoleName, target: Target) => T): T[] {
      return ROLES.flatMap((role) =>
        (['accessible', 'foreign', 'missing'] as const)
          .filter((t) =>
            t === 'accessible' ? accessible(role).length > 0 : t === 'foreign' ? foreignSite(role) : true,
          )
          .map((target) => make(role, target)),
      );
    }

    it.each(cases((role, target) => [role, target] as const))(
      'ticket.create by the %s in a %s site',
      async (role, target) => {
        const user = users[role];
        const site = target === 'accessible' ? firstOf(accessible(role)) : target === 'foreign' ? west : randomUUID();
        const id = randomUUID();
        const before = await siteState(site);
        const result = await one(user, 'ticket.create', { id, siteId: site, title: 'New', description: '' });
        if (target === 'accessible') {
          expect(result).toEqual({ id: 1, status: 'applied', version: expect.any(Number) });
          expect((await siteState(site)).rows.map((r: { id: string }) => r.id)).toContain(id);
          return;
        }
        // A site of others and a site that does not exist get the same answer.
        expect(result).toEqual({ id: 1, status: 'rejected', code: 'FORBIDDEN', message: 'No access to this site' });
        expect(await siteState(site)).toEqual(before);
        const { rowCount } = await ctx.db.query(`SELECT 1 FROM entities WHERE id = $1`, [id]);
        expect(rowCount).toBe(0);
      },
    );

    it.each(cases((role, target) => ROW_MUTATORS.map(([name, args]) => [name, role, target, args] as const)).flat())(
      '%s by the %s on a row of a %s site',
      async (name, role, target, args) => {
        const user = users[role];
        if (target === 'missing') {
          // A row that does not exist, named with a site the user can access, or none.
          const site = accessible(role)[0] ?? randomUUID();
          const result = await one(user, name, args({ ticketId: randomUUID(), partId: randomUUID(), site }));
          expect(result).toEqual(
            name === 'ticket.delete'
              ? { id: 1, status: 'applied' }
              : { id: 1, status: 'rejected', code: 'NOT_FOUND', message: expect.any(String) },
          );
          return;
        }
        const site = target === 'accessible' ? firstOf(accessible(role)) : (foreignSite(role) as string);
        const row = await ticketWithPart(site);
        const before = await siteState(site);
        // The client may claim any site; the server goes by the stored row.
        const claimed = accessible(role)[0] ?? site;
        const result = await one(user, name, args({ ...row, site: claimed }));
        if (target === 'accessible') {
          expect(result).toEqual({ id: 1, status: 'applied', version: expect.any(Number) });
          expect(await siteState(site)).not.toEqual(before);
          return;
        }
        expect(await siteState(site)).toEqual(before);
        // Exactly the answer for a row that does not exist: no code, message or detail tells the row is there.
        const missing = await one(user, name, args({ ticketId: randomUUID(), partId: randomUUID(), site: claimed }));
        expect(result).toEqual(missing);
      },
    );

    /** ticket.move from a site to another: both must be accessible. */
    const MOVES: ReadonlyArray<[RoleName, Target, Target, 'applied' | 'NOT_FOUND' | 'FORBIDDEN']> = [
      ['admin', 'accessible', 'accessible', 'applied'],
      ['admin', 'accessible', 'missing', 'FORBIDDEN'],
      ['technician of two sites', 'accessible', 'accessible', 'applied'],
      ['technician of two sites', 'accessible', 'foreign', 'FORBIDDEN'],
      ['technician of two sites', 'accessible', 'missing', 'FORBIDDEN'],
      ['technician of two sites', 'foreign', 'accessible', 'NOT_FOUND'],
      ['technician of one site', 'accessible', 'foreign', 'FORBIDDEN'],
      ['technician of one site', 'foreign', 'accessible', 'NOT_FOUND'],
      ['technician without sites', 'foreign', 'missing', 'NOT_FOUND'],
      ['revoked technician', 'foreign', 'missing', 'NOT_FOUND'],
    ];

    it.each(MOVES)('ticket.move by the %s from a %s site to a %s site: %s', async (role, from, to, outcome) => {
      const user = users[role];
      const mine = accessible(role);
      const fromSite = from === 'accessible' ? firstOf(mine) : (foreignSite(role) as string);
      const toSite =
        to === 'accessible' ? (mine.find((s) => s !== fromSite) as string) : to === 'foreign' ? west : randomUUID();
      const row = await ticketWithPart(fromSite);
      const before = { from: await siteState(fromSite), to: await siteState(toSite) };
      const result = await one(user, 'ticket.move', { id: row.ticketId, siteId: fromSite, toSiteId: toSite });
      if (outcome === 'applied') {
        expect(result).toEqual({ id: 1, status: 'applied', version: expect.any(Number) });
        const { rows } = await ctx.db.query<{ id: string; site_id: string }>(
          `SELECT id, site_id FROM entities WHERE id = ANY($1::uuid[]) ORDER BY id`,
          [[row.ticketId, row.partId]],
        );
        expect(rows.map((r) => r.site_id)).toEqual([toSite, toSite]);
        return;
      }
      expect(result).toEqual({ id: 1, status: 'rejected', code: outcome, message: expect.any(String) });
      expect({ from: await siteState(fromSite), to: await siteState(toSite) }).toEqual(before);
      if (outcome === 'NOT_FOUND') {
        const missing = await one(user, 'ticket.move', { id: randomUUID(), siteId: fromSite, toSiteId: toSite });
        expect(result).toEqual(missing);
      }
    });
  });

  describe('client ids', () => {
    const createIn = (siteId: string): Mutation => ({
      id: asMutationId(1),
      name: 'ticket.create',
      args: { id: randomUUID(), siteId, title: 'T', description: '' },
    });

    it.each(ROLES)('the %s retires a client id of its own, and is refused one of another user', async (role) => {
      const user = users[role];
      const own = randomUUID();
      expect((await ctx.api.request('DELETE', `/sync/clients/${own}`, { token: user.token })).status).toBe(200);

      const others = randomUUID();
      const owner = role === 'admin' ? users['technician of one site'] : admin;
      // A client id is taken by its first applied mutation.
      const take = await push(owner, [createIn(north)], others);
      precondition(take.body.results?.[0]?.status === 'applied', 'the other user took the client id');
      const refused = { status: 403, code: 'CLIENT_FORBIDDEN' };
      const retire = await ctx.api.request<{ code: string }>('DELETE', `/sync/clients/${others}`, {
        token: user.token,
      });
      const pushed = await push(user, [createIn(randomUUID())], others);
      const pulled = await ctx.api.get<{ code: string }>(`/sync/pull?cursor=0&clientId=${others}`, user.token);
      expect(
        [retire, pushed, pulled].map((r) => ({ status: r.status, code: (r.body as { code?: string }).code })),
      ).toEqual([refused, refused, refused]);
    });
  });

  describe('credentials', () => {
    const PATHS: ReadonlyArray<[string, 'GET' | 'POST' | 'DELETE', string, unknown]> = [
      ['/me', 'GET', '/me', undefined],
      ['pull', 'GET', '/sync/pull?cursor=0', undefined],
      ['snapshot', 'GET', '/sync/snapshot', undefined],
      ['push', 'POST', '/sync/push', { clientId: randomUUID(), mutations: [] }],
      ['retire', 'DELETE', `/sync/clients/${randomUUID()}`, undefined],
    ];

    it.each(PATHS)(
      '%s answers 401 to an unknown token, no token, and a valid token in the URL',
      async (_, method, path, body) => {
        const unknown = await ctx.api.request(method, path, { token: randomBytes(24).toString('hex'), body });
        const none = await ctx.api.request(method, path, { body });
        const sep = path.includes('?') ? '&' : '?';
        const inUrl = await ctx.api.request(method, `${path}${sep}token=${admin.token}`, { body });
        expect([unknown.status, none.status, inUrl.status]).toEqual([401, 401, 401]);
      },
    );

    it('the event stream answers 401 to an unknown token, no token, and a valid token in the URL', async () => {
      const port = await listenOnLoopback(ctx.server.app);
      const unknown = await openStream(port, { authorization: `Bearer ${randomBytes(24).toString('hex')}` });
      const none = await openStream(port, {});
      unknown.close();
      none.close();
      const res = await ctx.api.get(`/sync/stream?token=${admin.token}`);
      expect([unknown.status, none.status, res.status]).toEqual([401, 401, 401]);
    });
  });
});
