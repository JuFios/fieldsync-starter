import { randomUUID } from 'node:crypto';
import { asMutationId } from '@fieldsync/sync-core';
import type { Mutation, PushResponse } from '@fieldsync/sync-core';
import { precondition } from '@fieldsync/test-kit';
import { describeWithDb, useIntegration } from '../support/integration';

/** A client id belongs to the user who pushed with it first; other users must not use it. */
describeWithDb('a client id of another user', () => {
  const ctx = useIntegration();

  async function twoTechnicians() {
    const site = await ctx.fixtures.site();
    return { site, owner: await ctx.fixtures.technician(site), other: await ctx.fixtures.technician(site) };
  }

  it("refuses another user's copy of the owner's mutations, and the owner still gets their outcome", async () => {
    const { site, owner, other } = await twoTechnicians();
    const clientId = randomUUID();
    const ticket = randomUUID();
    const mutations: Mutation[] = [
      {
        id: asMutationId(1),
        name: 'ticket.create',
        args: { id: ticket, siteId: site, title: 'Pump', description: 'Leaks' },
      },
      // Rejected with the stored values in its details.
      {
        id: asMutationId(2),
        name: 'ticket.update',
        args: { id: ticket, siteId: site, title: 'X', base: { title: 'Old' } },
      },
    ];
    const first = await ctx.api.post<PushResponse>('/sync/push', { clientId, mutations }, owner.token);
    precondition(first.body.results?.[1]?.status === 'rejected', `setup answered ${JSON.stringify(first.body)}`);

    const copy = await ctx.api.post<{ code: string; results?: unknown }>(
      '/sync/push',
      { clientId, mutations },
      other.token,
    );
    expect({ status: copy.status, code: copy.body.code, results: copy.body.results }).toEqual({
      status: 403,
      code: 'CLIENT_FORBIDDEN',
      results: undefined,
    });
    const again = await ctx.api.post<PushResponse>('/sync/push', { clientId, mutations }, owner.token);
    expect(again.body.results?.[1]).toMatchObject({ status: 'rejected', code: 'FIELD_CONFLICT' });
  });

  // F-33: the original took any client id with any token.
  it("does not let another user's push take the next mutation id of the owner's client", async () => {
    const { site, owner, other } = await twoTechnicians();
    const clientId = randomUUID();
    const create = (id: number): Mutation => ({
      id: asMutationId(id),
      name: 'ticket.create',
      args: { id: randomUUID(), siteId: site, title: `T${id}`, description: '' },
    });
    precondition(
      (await ctx.api.post('/sync/push', { clientId, mutations: [create(1)] }, owner.token)).status === 201,
      'setup',
    );
    await ctx.api.post('/sync/push', { clientId, mutations: [create(2)] }, other.token);
    const res = await ctx.api.post<PushResponse>('/sync/push', { clientId, mutations: [create(2)] }, owner.token);
    expect(res.body.results?.[0]?.status).toBe('applied');
  });

  it("does not tell another user the last mutation id of the owner's client in a pull", async () => {
    const { site, owner, other } = await twoTechnicians();
    const clientId = randomUUID();
    const first = await ctx.api.post(
      '/sync/push',
      {
        clientId,
        mutations: [
          { id: 1, name: 'ticket.create', args: { id: randomUUID(), siteId: site, title: 'T', description: '' } },
        ],
      },
      owner.token,
    );
    precondition(first.status === 201, `setup answered ${first.status}`);
    const res = await ctx.api.get<{ code?: string; lastMutationId?: number }>(
      `/sync/pull?cursor=0&limit=1&clientId=${clientId}`,
      other.token,
    );
    expect(res.status).toBe(403);
    expect(res.body.lastMutationId).toBeUndefined();
  });

  it("does not tell another user the last mutation id of the owner's client in an empty push", async () => {
    const { site, owner, other } = await twoTechnicians();
    const clientId = randomUUID();
    const first = await ctx.api.post(
      '/sync/push',
      {
        clientId,
        mutations: [
          { id: 1, name: 'ticket.create', args: { id: randomUUID(), siteId: site, title: 'T', description: '' } },
        ],
      },
      owner.token,
    );
    precondition(first.status === 201, `setup answered ${first.status}`);
    // A batch without mutations applies nothing, so it never reached the check of the client's owner.
    const res = await ctx.api.post<{ code?: string; lastMutationId?: number }>(
      '/sync/push',
      { clientId, mutations: [] },
      other.token,
    );
    expect({ status: res.status, code: res.body.code, lastMutationId: res.body.lastMutationId }).toEqual({
      status: 403,
      code: 'CLIENT_FORBIDDEN',
      lastMutationId: undefined,
    });
  });
});
