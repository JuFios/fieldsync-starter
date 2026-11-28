import { asMutationId, asVersion, MemoryStorage, StorageFailure, SyncClient, type Transport } from '../src';
import { CLIENT_ID } from './support/ids';

const SITE = '33333333-3333-4333-8333-333333333333';
const ticket = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const create = (n: number) => ({ id: ticket(n), siteId: SITE, title: `T${n}`, description: '' });

/** A server that is never reachable. */
const offline: Transport = {
  push: () => Promise.reject(new Error('offline')),
  pull: () => Promise.reject(new Error('offline')),
  snapshot: () => Promise.reject(new Error('offline')),
};

const clients: SyncClient[] = [];
function client(storage: MemoryStorage, transport: Transport = offline): SyncClient {
  const c = new SyncClient({ clientId: CLIENT_ID, transport, storage, live: false });
  clients.push(c);
  return c;
}
afterEach(() => {
  for (const c of clients.splice(0)) c.dispose();
});

describe('unsyncedCount', () => {
  it('counts what another tab stored before this one was told about it', async () => {
    // Two tabs on one storage that do not hear from each other: as before a tab message arrives.
    const storage = new MemoryStorage();
    const here = client(storage);
    const other = client(storage);
    await Promise.all([here.ready, other.ready]);
    await other.mutate('ticket.create', create(1));
    await other.mutate('ticket.create', create(2));

    expect(here.pendingCount).toBe(0);
    await expect(here.unsyncedCount()).resolves.toBe(2);
  });

  it('does not count what the server already applied and only waits for its change to be pulled', async () => {
    const storage = new MemoryStorage();
    const applying: Transport = {
      ...offline,
      push: (req) =>
        Promise.resolve({
          results: req.mutations.map((m) => ({ id: m.id, status: 'applied' as const, version: asVersion(7) })),
          lastMutationId: asMutationId(req.mutations.length),
        }),
    };
    const c = client(storage, applying);
    await c.ready;
    await c.mutate('ticket.create', create(1));
    // The push is applied; the pull that would settle it fails.
    await c.sync();
    expect(c.pendingCount).toBe(1);
    await expect(c.unsyncedCount()).resolves.toBe(0);
  });

  it('rejects with a StorageFailure when the queue cannot be read', async () => {
    const storage = new MemoryStorage();
    const c = client(storage);
    await c.ready;
    jest.spyOn(storage, 'loadQueue').mockRejectedValue(new Error('disk'));
    await expect(c.unsyncedCount()).rejects.toBeInstanceOf(StorageFailure);
  });
});
