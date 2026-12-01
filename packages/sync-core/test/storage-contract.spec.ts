import 'fake-indexeddb/auto';
import {
  asMutationId,
  asVersion,
  IdbSyncStorage,
  MemoryStorage,
  RejectionAlreadyResolved,
  type SyncStorage,
} from '../src';

let dbCount = 0;
const storages: Array<[string, () => Promise<SyncStorage>]> = [
  ['IdbSyncStorage', () => IdbSyncStorage.open(`fieldsync-contract-${(dbCount += 1)}`)],
  ['MemoryStorage', () => Promise.resolve(new MemoryStorage())],
];

const opened: SyncStorage[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
});

describe.each(storages)('%s', (_label, make) => {
  async function storage(): Promise<SyncStorage> {
    const s = await make();
    opened.push(s);
    return s;
  }

  it('refuses a change that both puts and deletes one row, and keeps the state as it was', async () => {
    const s = await storage();
    await s.commit({ meta: { cursor: asVersion(1), sites: [] }, base: { put: [['ticket/a', { id: 'a', v: 1 }]] } });
    // Which of the two would win depends on the order the storage applies them in: the change is
    // ambiguous, and the caller must say what the row ends as.
    await expect(
      s.commit({
        meta: { cursor: asVersion(3) },
        base: { put: [['ticket/a', { id: 'a', v: 2 }]], delete: ['ticket/a'] },
      }),
    ).rejects.toThrow(TypeError);
    const state = await s.load();
    expect(state.meta).toMatchObject({ cursor: 1, sites: [] });
    expect([...state.base]).toEqual([['ticket/a', { id: 'a', v: 1 }]]);
  });

  it('keeps a cursor only together with the sites its rows cover: one without the other is no state', async () => {
    const s = await storage();
    await s.commit({ meta: { cursor: asVersion(4) } });
    expect((await s.load()).meta).toMatchObject({ cursor: null, sites: null });
  });

  it('replaces kept rejections by their seq, and does not bring back one removed meanwhile', async () => {
    const s = await storage();
    const mutation = (id: number) => ({ id: asMutationId(id), name: 'ticket.update' as const, args: { id: 'a' } });
    const rejection = (id: number) => ({ mutation: mutation(id), code: 'FIELD_CONFLICT' as const, message: `r${id}` });
    await s.commit({ rejections: { add: [rejection(1), rejection(2)] } });
    const [first, second] = (await s.loadQueue()).rejections;
    if (!first || !second) throw new Error('both rejections are stored');
    await s.commit({ rejections: { clear: true } });
    await s.commit({ rejections: { add: [rejection(3)] } });
    const [third] = (await s.loadQueue()).rejections;
    if (!third) throw new Error('the third rejection is stored');

    await s.commit({
      rejections: {
        update: [
          { ...second, message: 'gone' },
          { ...third, message: 'withheld' },
        ],
      },
    });
    expect((await s.loadQueue()).rejections).toEqual([{ ...third, message: 'withheld' }]);
  });
  it('queues one answer per kept rejection, and none to a rejection that is no longer kept', async () => {
    const s = await storage();
    const rejected = { id: asMutationId(1), name: 'ticket.update' as const, args: { id: 'a' } };
    await s.commit({
      rejections: {
        add: [
          { mutation: rejected, code: 'NOT_FOUND', message: 'gone' },
          { mutation: rejected, code: 'NOT_FOUND', message: 'gone too' },
        ],
      },
    });
    const [answered, dismissed] = (await s.loadQueue()).rejections;
    if (!answered || !dismissed) throw new Error('both rejections are stored');
    const answer = (resolves: number) => ({
      name: 'ticket.update' as const,
      args: { id: 'a' },
      queuedAt: 't',
      resolves,
    });

    const first = await s.enqueue(answer(answered.seq));
    // A second tab that still shows the answered rejection, or one dismissed meanwhile.
    await expect(s.enqueue(answer(answered.seq))).rejects.toEqual(new RejectionAlreadyResolved(answered.seq));
    await s.commit({ rejections: { delete: [dismissed.seq] } });
    await expect(s.enqueue(answer(dismissed.seq))).rejects.toBeInstanceOf(RejectionAlreadyResolved);

    const stored = await s.loadQueue();
    expect(stored.pending.map((q) => q.seq)).toEqual([first.seq]);
    expect(stored.rejections).toEqual([]);
    // The refused answers took no mutation id either.
    const next = await s.enqueue({ name: 'ticket.update', args: { id: 'a' }, queuedAt: 't' });
    expect(next.mutation.id).toBe(first.mutation.id + 1);
  });
});
