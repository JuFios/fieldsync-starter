import { storeState } from './support/stored';
import {
  asVersion,
  MemoryStorage,
  SyncClient,
  type Change,
  type PullResponse,
  type PushRequest,
  type PushResponse,
  type SnapshotPage,
  asMutationId,
} from '../src';
import { CLIENT_ID } from './support/ids';

const SITE = '33333333-3333-4333-8333-333333333333';
const TICKET = '00000000-0000-4000-8000-000000000001';

const ticketChange = (version: number): Change => ({
  version: asVersion(version),
  entity: 'ticket',
  id: TICKET,
  siteId: SITE,
  op: 'put',
  data: { id: TICKET, siteId: SITE, title: 'Mine', description: '', status: 'open' },
});

/** Applies every pushed mutation at the given log version; pulls answer from a script, or fail. */
class ScriptedTransport {
  pulls: Array<() => Promise<PullResponse>> = [];

  push(req: PushRequest): Promise<PushResponse> {
    return Promise.resolve({
      results: req.mutations.map((m) => ({ id: m.id, status: 'applied' as const, version: asVersion(3) })),
      lastMutationId: req.mutations.at(-1)?.id ?? 0,
    });
  }

  pull(): Promise<PullResponse> {
    const next = this.pulls.shift();
    return next ? next() : Promise.reject(new Error('offline'));
  }

  snapshot(): Promise<SnapshotPage> {
    return Promise.reject(new Error('these tests start from a stored state'));
  }
}

/** A client that synced before: it has a stored state, so it reads the log and never a snapshot. */
function client(transport: ScriptedTransport): SyncClient {
  const storage = new MemoryStorage();
  storeState(storage, { cursor: 0, lastMutationId: 0, base: {} });
  return new SyncClient({ clientId: CLIENT_ID, transport, storage });
}

/**
 * A mutation the server applied stays in the optimistic view until the client has its effect, that
 * is until the client's cursor reaches the version of the mutation's last change. Before that the
 * view would lose the user's change whenever the sync is interrupted.
 */
describe('acknowledged mutations', () => {
  it('stay visible when the pull after the push fails', async () => {
    const transport = new ScriptedTransport();
    const c = client(transport);
    try {
      await c.mutate('ticket.create', { id: TICKET, siteId: SITE, title: 'Mine', description: '' });
      await c.sync();
      expect(c.rows('ticket').map((t) => t.title)).toEqual(['Mine']);
    } finally {
      c.dispose();
    }
  });

  it('stay visible when a page acknowledges them before the page with their change fails', async () => {
    const transport = new ScriptedTransport();
    // The first page ends before the change; it already reports the mutation as applied.
    transport.pulls = [
      () =>
        Promise.resolve({
          changes: [],
          nextCursor: asVersion(2),
          hasMore: true,
          lastMutationId: asMutationId(1),
          head: asVersion(3),
          sites: [SITE],
        }),
    ];
    const c = client(transport);
    try {
      await c.mutate('ticket.create', { id: TICKET, siteId: SITE, title: 'Mine', description: '' });
      await c.sync();
      expect(c.rows('ticket').map((t) => t.title)).toEqual(['Mine']);
    } finally {
      c.dispose();
    }
  });

  it('leave the queue once the pull delivers their change, and are not applied twice', async () => {
    const transport = new ScriptedTransport();
    transport.pulls = [
      () =>
        Promise.resolve({
          changes: [ticketChange(3)],
          nextCursor: asVersion(3),
          hasMore: false,
          lastMutationId: asMutationId(1),
          head: asVersion(3),
          sites: [SITE],
        }),
    ];
    const c = client(transport);
    try {
      await c.mutate('ticket.create', { id: TICKET, siteId: SITE, title: 'Mine', description: '' });
      await c.sync();
      expect({ pending: c.pendingCount, titles: c.rows('ticket').map((t) => t.title) }).toEqual({
        pending: 0,
        titles: ['Mine'],
      });
    } finally {
      c.dispose();
    }
  });

  it('stay visible after a duplicate answer without a version, until a pull completes', async () => {
    // A copy answered after the server's results were collected carries no version.
    const transport = new ScriptedTransport();
    transport.push = (req: PushRequest) =>
      Promise.resolve({
        results: req.mutations.map((m) => ({ id: m.id, status: 'duplicate' as const })),
        lastMutationId: req.mutations.at(-1)?.id ?? 0,
      });
    const c = client(transport);
    try {
      await c.mutate('ticket.create', { id: TICKET, siteId: SITE, title: 'Mine', description: '' });
      await c.sync();
      expect({ pending: c.pendingCount, titles: c.rows('ticket').map((t) => t.title) }).toEqual({
        pending: 1,
        titles: ['Mine'],
      });
      transport.pulls = [
        () =>
          Promise.resolve({
            changes: [ticketChange(3)],
            nextCursor: asVersion(3),
            hasMore: false,
            lastMutationId: asMutationId(1),
            head: asVersion(3),
            sites: [SITE],
          }),
      ];
      await c.sync();
      expect({ pending: c.pendingCount, titles: c.rows('ticket').map((t) => t.title) }).toEqual({
        pending: 0,
        titles: ['Mine'],
      });
    } finally {
      c.dispose();
    }
  });
});
