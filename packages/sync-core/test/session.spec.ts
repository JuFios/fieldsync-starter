import {
  BrowserSession,
  databaseNameFor,
  databaseOf,
  isSessionId,
  sessionAfter,
  type Session,
  type SessionId,
} from '../src';

/** `localStorage` as one tab reads it. */
function memoryStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

const id = (n: number): SessionId => {
  const value = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  if (!isSessionId(value)) throw new Error('not a sign-in id');
  return value;
};

describe('BrowserSession', () => {
  it('stores a token with an id of its own sign-in, and forgets both on sign-out', () => {
    const storage = memoryStorage();
    let n = 0;
    const sessions = new BrowserSession(storage, () => id((n += 1)));
    expect(sessions.current()).toBeNull();
    expect(sessions.signIn('tech-a-token')).toEqual({ token: 'tech-a-token', id: id(1) });
    expect(sessions.current()).toEqual({ token: 'tech-a-token', id: id(1) });
    // Signing in again with the same token is another session.
    expect(sessions.signIn('tech-a-token')).toEqual({ token: 'tech-a-token', id: id(2) });
    sessions.signOut();
    expect(sessions.current()).toBeNull();
    expect(storage.data.size).toBe(0);
  });

  it('gives every sign-in a random UUID by default', () => {
    const sessions = new BrowserSession(memoryStorage());
    const first = sessions.signIn('tech-a-token');
    const second = sessions.signIn('tech-a-token');
    expect(isSessionId(first.id)).toBe(true);
    expect(second.id).not.toBe(first.id);
  });

  it('stores nothing when the id source gives something other than a UUID', () => {
    const storage = memoryStorage();
    expect(() => new BrowserSession(storage, () => 'not-a-uuid').signIn('tech-a-token')).toThrow(RangeError);
    expect(storage.data.size).toBe(0);
  });

  it('reads a token stored before sessions had ids, or with a damaged id, as a session without one', () => {
    const storage = memoryStorage();
    storage.setItem('fs_token', 'tech-a-token');
    expect(new BrowserSession(storage).current()).toEqual({ token: 'tech-a-token', id: null });
    storage.setItem('fs_session', 'edited by hand');
    expect(new BrowserSession(storage).current()).toEqual({ token: 'tech-a-token', id: null });
  });

  it('renews a session with a new token and id, keeping the database of the one it replaces', async () => {
    const storage = memoryStorage();
    let n = 0;
    const sessions = new BrowserSession(storage, () => id((n += 1)));
    const first = sessions.signIn('old-token');
    const database = await databaseOf(first);
    expect(database).toBe(await databaseNameFor('old-token'));

    const renewed = sessions.renew('new-token', database);
    expect(renewed).toEqual({ token: 'new-token', id: id(2), database });
    expect(sessions.current()).toEqual(renewed);
    await expect(databaseOf(renewed)).resolves.toBe(database);
    // It is another sign-in: a tab that left the first one takes it up.
    expect(sessionAfter(first, sessions.current())).toEqual(renewed);

    // A fresh sign-in uses the database of its own token again.
    expect(sessions.signIn('other-token')).toEqual({ token: 'other-token', id: id(3) });
    sessions.renew('new-token', database);
    sessions.signOut();
    expect(storage.data.size).toBe(0);
  });

  it('renews only into a client database, and ignores a stored name that is not one', async () => {
    const storage = memoryStorage();
    const sessions = new BrowserSession(storage, () => id(1));
    expect(() => sessions.renew('new-token', 'other-app-db')).toThrow(RangeError);
    expect(storage.data.size).toBe(0);
    sessions.signIn('tech-a-token');
    storage.setItem('fs_database', 'other-app-db');
    expect(sessions.current()).toEqual({ token: 'tech-a-token', id: id(1) });
    await expect(databaseOf({ token: 'tech-a-token', id: id(1) })).resolves.toBe(await databaseNameFor('tech-a-token'));
  });
});

describe('sessionAfter', () => {
  const left: Session = { token: 'tech-a-token', id: id(1) };

  it('is signed out when nothing is stored', () => {
    expect(sessionAfter(left, null)).toBeNull();
    expect(sessionAfter(null, null)).toBeNull();
  });

  it('is signed out when what is stored is still the session left: a read that lags behind', () => {
    expect(sessionAfter(left, { ...left })).toBeNull();
    expect(sessionAfter({ token: 'tech-a-token', id: null }, { token: 'tech-a-token', id: null })).toBeNull();
  });

  it('takes up a session signed in since, also of the same token', () => {
    expect(sessionAfter(left, { token: 'tech-a-token', id: id(2) })).toEqual({ token: 'tech-a-token', id: id(2) });
    expect(sessionAfter(left, { token: 'tech-b-token', id: id(2) })).toEqual({ token: 'tech-b-token', id: id(2) });
    expect(sessionAfter(null, left)).toEqual(left);
  });
});
