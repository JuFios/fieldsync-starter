import {
  asClientId,
  asLastMutationId,
  asVersion,
  MemoryStorage,
  SyncClient,
  type Change,
  type Profile,
  type PullResponse,
  type PushRequest,
  type PushResponse,
  type Rejection,
  type Row,
  type SnapshotPage,
  type Transport,
} from '@fieldsync/sync-core';

export const NORTH = '11111111-1111-4111-8111-111111111111';
export const SOUTH = '22222222-2222-4222-8222-222222222222';
export const CLIENT = asClientId('c1000000-0000-4000-8000-000000000001');

export const ticket = (id: string, title: string, extra: Partial<Row> = {}): Row => ({
  id,
  siteId: NORTH,
  title,
  description: '',
  status: 'open',
  ...extra,
});

/**
 * A server in memory, as the client sees it over HTTP: a snapshot of its rows, an empty change log,
 * the user's sites with names, and an answer for every pushed mutation (`answer`; applied by default).
 * Unreachable while `online` is false.
 */
export class FakeServer implements Transport {
  online = true;
  sites: Profile['sites'] = [
    { id: NORTH, name: 'North' },
    { id: SOUTH, name: 'South' },
  ];
  readonly rows = new Map<string, { entity: 'ticket' | 'part'; row: Row }>();
  readonly pushed: PushRequest[] = [];
  answer: (m: PushRequest['mutations'][number]) => Rejection | undefined = () => undefined;

  put(entity: 'ticket' | 'part', row: Row): void {
    this.rows.set(`${entity}/${String(row.id)}`, { entity, row });
  }

  private reachable(): Promise<void> {
    return this.online ? Promise.resolve() : Promise.reject(new TypeError('Failed to fetch'));
  }

  async push(req: PushRequest): Promise<PushResponse> {
    await this.reachable();
    this.pushed.push(structuredClone(req));
    const results = req.mutations.map((m) => {
      const rejection = this.answer(m);
      return rejection
        ? { id: m.id, status: 'rejected' as const, ...rejection }
        : { id: m.id, status: 'applied' as const };
    });
    return { results, lastMutationId: asLastMutationId(req.mutations.at(-1)?.id ?? 0) };
  }

  async pull(cursor: number): Promise<PullResponse> {
    await this.reachable();
    const changes: Change[] = [];
    return {
      changes,
      nextCursor: asVersion(cursor),
      hasMore: false,
      lastMutationId: 0,
      head: asVersion(cursor),
      sites: this.sites.map((s) => s.id),
    };
  }

  async snapshot(): Promise<SnapshotPage> {
    await this.reachable();
    const rows = [...this.rows.values()].map(({ entity, row }) => ({
      entity,
      id: String(row.id),
      siteId: String(row.siteId),
      data: row,
    }));
    return { watermark: asVersion(0), head: asVersion(0), sites: this.sites.map((s) => s.id), rows, next: null };
  }

  async me(): Promise<Profile> {
    await this.reachable();
    return { id: 'u1', role: 'technician', sites: this.sites };
  }
}

const clients: SyncClient[] = [];

/** Disposes every client a test made, so no retry timer of one outlives its test (see setup.ts). */
export function disposeClients(): void {
  for (const client of clients.splice(0)) client.dispose();
}

/** A real sync client on a memory storage, syncing only when asked (no stream); disposed after the test. */
export function clientOf(server: FakeServer, storage = new MemoryStorage()): SyncClient {
  const client = new SyncClient({
    clientId: CLIENT,
    transport: server,
    storage,
    live: false,
    requestTimeoutMs: Number.POSITIVE_INFINITY,
  });
  clients.push(client);
  return client;
}

/**
 * Counts the listeners a client has: every subscription made through `subscribe` until it is undone.
 * Wraps the client's own method, so what is counted is exactly what components did with it.
 */
export function countListeners(client: SyncClient): { readonly active: number } {
  const counter = { active: 0 };
  const subscribe = client.subscribe.bind(client);
  jest.spyOn(client, 'subscribe').mockImplementation((listener) => {
    counter.active += 1;
    const unsubscribe = subscribe(listener);
    let done = false;
    return () => {
      if (!done) counter.active -= 1;
      done = true;
      unsubscribe();
    };
  });
  return counter;
}
