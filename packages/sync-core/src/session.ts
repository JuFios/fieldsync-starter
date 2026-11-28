/** Where the web app keeps who is signed in (`localStorage`): the token, and the id of its sign-in. */
const TOKEN_KEY = 'fs_token';
const SESSION_KEY = 'fs_session';

/** One sign-in: its token, and an id new on every sign-in (null for one stored before ids existed). */
export interface Session {
  token: string;
  id: string | null;
}

/**
 * Who is signed in, as this tab reads it. Tabs see each other's writes to `localStorage`
 * asynchronously, so a tab may still read a session another tab has signed out; the id of a sign-in
 * tells a session signed in since (even with the same token) apart from such a late read (see
 * {@link sessionAfter}).
 */
export class BrowserSession {
  constructor(
    private readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
    private readonly newId: () => string = () => globalThis.crypto.randomUUID(),
  ) {}

  current(): Session | null {
    const token = this.storage.getItem(TOKEN_KEY);
    return token === null ? null : { token, id: this.storage.getItem(SESSION_KEY) };
  }

  signIn(token: string): Session {
    const session = { token, id: this.newId() };
    this.storage.setItem(SESSION_KEY, session.id);
    this.storage.setItem(TOKEN_KEY, token);
    return session;
  }

  /** The token goes first: without it, nobody is signed in, whatever is left of the rest. */
  signOut(): void {
    this.storage.removeItem(TOKEN_KEY);
    this.storage.removeItem(SESSION_KEY);
  }
}

/**
 * The session a tab that left `left` (signed out, or told of a sign-out) is in now, given what it
 * reads as `stored`; null when nobody is signed in. Reading the session it left is taken for a read
 * that lags behind the sign-out, not for a sign-in: a sign-in since has an id of its own.
 */
export function sessionAfter(left: Session | null, stored: Session | null): Session | null {
  if (stored === null) return null;
  if (left !== null && stored.token === left.token && stored.id === left.id) return null;
  return stored;
}
