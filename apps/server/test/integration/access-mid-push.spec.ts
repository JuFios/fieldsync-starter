import { randomBytes, randomUUID } from 'node:crypto';
import { asMutationId, type Mutation, type PushResponse } from '@fieldsync/sync-core';
import { describeWithDb, useIntegration } from '../support/integration';

/**
 * A push applies its mutations one by one, each in its own transaction. Access that changes between
 * two of them counts from the next one on: the role and the token are read in each mutation's
 * transaction, not taken from the start of the request.
 */
describeWithDb('access that changes while a push is applied', () => {
  const ctx = useIntegration();

  /** Runs `statement` inside the transaction of the first mutation the client gets applied. */
  async function afterFirstMutationOf(clientId: string, statement: string, params: unknown[]): Promise<void> {
    const fn = `test_after_first_${randomBytes(6).toString('hex')}`;
    const literals = params.map((p) => `'${String(p)}'`);
    const sql = statement.replace(/\$(\d+)/g, (_m, i: string) => literals[Number(i) - 1] ?? 'NULL');
    await ctx.db.query(`
      CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.client_id = '${clientId}' AND NEW.mutation_id = 1 THEN ${sql}; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER ${fn} AFTER INSERT ON mutation_results FOR EACH ROW EXECUTE FUNCTION ${fn}();
    `);
  }

  const create = (id: number, siteId: string): Mutation => ({
    id: asMutationId(id),
    name: 'ticket.create',
    args: { id: randomUUID(), siteId, title: `t${id}`, description: '' },
  });

  it('applies the rest of the batch with the role the user has now: an admin made a technician', async () => {
    const north = await ctx.fixtures.site('North');
    const admin = await ctx.fixtures.admin();
    const clientId = randomUUID();
    await afterFirstMutationOf(clientId, `UPDATE users SET role = 'technician' WHERE id = $1`, [admin.id]);

    const res = await ctx.api.post<PushResponse>(
      '/sync/push',
      { clientId, mutations: [create(1, north), create(2, north)] },
      admin.token,
    );

    expect(res.status).toBe(201);
    expect(res.body.results.map((r) => (r.status === 'rejected' ? r.code : r.status))).toEqual([
      'applied',
      'FORBIDDEN',
    ]);
    const { rows } = await ctx.db.query(`SELECT count(*)::int AS n FROM entities WHERE site_id = $1`, [north]);
    expect(rows[0]).toEqual({ n: 1 });
  });

  it('applies nothing more once the token was replaced, and answers 401', async () => {
    const north = await ctx.fixtures.site('North');
    const tech = await ctx.fixtures.technician(north);
    const clientId = randomUUID();
    await afterFirstMutationOf(
      clientId,
      `UPDATE users SET token_hash = sha256(convert_to(gen_random_uuid()::text, 'UTF8')) WHERE id = $1`,
      [tech.id],
    );

    const res = await ctx.api.post<PushResponse>(
      '/sync/push',
      { clientId, mutations: [create(1, north), create(2, north)] },
      tech.token,
    );

    expect(res.status).toBe(401);
    const { rows } = await ctx.db.query(`SELECT count(*)::int AS n FROM entities WHERE site_id = $1`, [north]);
    expect(rows[0]).toEqual({ n: 1 });
  });
});
