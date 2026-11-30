import { randomUUID } from 'node:crypto';
import { asMutationId, type Mutation, type PushResponse } from '@fieldsync/sync-core';
import { LogCapture, type LogRecord } from '../support/log-capture';
import { describeWithDb, useIntegration } from '../support/integration';

/**
 * Task 3.3.8: the client id and the mutation id are on every record a push writes about a mutation,
 * whatever logged it, and on the request's final record the client id; with pushes of two clients
 * running at once, no record carries the other client's ids.
 */
describeWithDb('client and mutation ids in the log of a push', () => {
  const log = new LogCapture();
  const ctx = useIntegration({ LOG_LEVEL: 'debug' }, log);

  /** A batch of `count` ticket creations, every third one with a status no ticket can start in. */
  function batch(site: string, count: number): Mutation[] {
    return Array.from({ length: count }, (_, i) => {
      const id = asMutationId(i + 1);
      const ticket = randomUUID();
      return i % 3 === 2
        ? { id, name: 'ticket.setStatus', args: { id: ticket, from: 'open', to: 'done' } }
        : { id, name: 'ticket.create', args: { id: ticket, siteId: site, title: `T${i}`, description: '' } };
    });
  }

  it('names the client and the mutation on every record of a mutation, with two pushes at once', async () => {
    const site = await ctx.fixtures.site();
    const users = [await ctx.fixtures.technician(site), await ctx.fixtures.technician(site)];
    const clients = [randomUUID(), randomUUID()];
    const COUNT = 30;

    const answers = await Promise.all(
      users.map((user, i) =>
        ctx.api.post<PushResponse>('/sync/push', { clientId: clients[i], mutations: batch(site, COUNT) }, user.token),
      ),
    );
    expect(answers.map((a) => a.status)).toEqual([201, 201]);

    const ofMutations = log.records.filter((r) => typeof r.event === 'string' && r.event.startsWith('mutation.'));
    // One record per mutation of each client: applied ones at debug, rejected ones at info.
    for (const clientId of clients) {
      const mine = ofMutations.filter((r) => r.clientId === clientId);
      expect(mine.map((r) => r.mutationId).sort((a, b) => Number(a) - Number(b))).toEqual(
        Array.from({ length: COUNT }, (_, i) => i + 1),
      );
      expect(mine.filter((r) => r.event === 'mutation.rejected')).toHaveLength(COUNT / 3);
      expect(mine.every((r) => typeof r.mutation === 'string')).toBe(true);
    }
    expect(ofMutations).toHaveLength(2 * COUNT);

    // Every record of a request belongs to it: the request id ties each mutation record to the push
    // of the same client, never to the other one's.
    const finals = log.records.filter(
      (r) => r.msg === 'request completed' && (r.req as LogRecord).path === '/sync/push',
    );
    expect(finals.map((r) => r.clientId).sort()).toEqual([...clients].sort());
    for (const final of finals) {
      const ofRequest = ofMutations.filter((r) => r.requestId === final.requestId);
      expect(ofRequest).toHaveLength(COUNT);
      expect(new Set(ofRequest.map((r) => r.clientId))).toEqual(new Set([final.clientId]));
      expect(final.userId).toEqual(expect.any(String));
    }
  });
});
