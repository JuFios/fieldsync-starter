import { BrowserSession, sessionAfter, type Session } from '../src';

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

describe('BrowserSession', () => {
  it('stores a token with an id of its own sign-in, and forgets both on sign-out', () => {
    const storage = memoryStorage();
    let n = 0;
    const sessions = new BrowserSession(storage, () => `id-${(n += 1)}`);
    expect(sessions.current()).toBeNull();
    expect(sessions.signIn('tech-a-token')).toEqual({ token: 'tech-a-token', id: 'id-1' });
    expect(sessions.current()).toEqual({ token: 'tech-a-token', id: 'id-1' });
    // Signing in again with the same token is another session.
    expect(sessions.signIn('tech-a-token')).toEqual({ token: 'tech-a-token', id: 'id-2' });
    sessions.signOut();
    expect(sessions.current()).toBeNull();
    expect(storage.data.size).toBe(0);
  });

  it('reads a token stored before sessions had ids as a session without one', () => {
    const storage = memoryStorage();
    storage.setItem('fs_token', 'tech-a-token');
    expect(new BrowserSession(storage).current()).toEqual({ token: 'tech-a-token', id: null });
  });
});

describe('sessionAfter', () => {
  const left: Session = { token: 'tech-a-token', id: 'id-1' };

  it('is signed out when nothing is stored', () => {
    expect(sessionAfter(left, null)).toBeNull();
    expect(sessionAfter(null, null)).toBeNull();
  });

  it('is signed out when what is stored is still the session left: a read that lags behind', () => {
    expect(sessionAfter(left, { ...left })).toBeNull();
    expect(sessionAfter({ token: 'tech-a-token', id: null }, { token: 'tech-a-token', id: null })).toBeNull();
  });

  it('takes up a session signed in since, also of the same token', () => {
    expect(sessionAfter(left, { token: 'tech-a-token', id: 'id-2' })).toEqual({ token: 'tech-a-token', id: 'id-2' });
    expect(sessionAfter(left, { token: 'tech-b-token', id: 'id-2' })).toEqual({ token: 'tech-b-token', id: 'id-2' });
    expect(sessionAfter(null, left)).toEqual(left);
  });
});
