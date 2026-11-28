import 'fake-indexeddb/auto';
import { asVersion, IdbSyncStorage, MemoryStorage, type SyncStorage } from '../src';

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
    await s.commit({ meta: { cursor: asVersion(1) }, base: { put: [['ticket/a', { id: 'a', v: 1 }]] } });
    // Which of the two would win depends on the order the storage applies them in: the change is
    // ambiguous, and the caller must say what the row ends as.
    await expect(
      s.commit({
        meta: { cursor: asVersion(3) },
        base: { put: [['ticket/a', { id: 'a', v: 2 }]], delete: ['ticket/a'] },
      }),
    ).rejects.toThrow(TypeError);
    const state = await s.load();
    expect(state.meta.cursor).toBe(1);
    expect([...state.base]).toEqual([['ticket/a', { id: 'a', v: 1 }]]);
  });
});
