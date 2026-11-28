/** Where the web app keeps who is signed in (`localStorage`): the token, and the id of its sign-in. */
const TOKEN_KEY = 'fs_token';
const SESSION_KEY = 'fs_session';

/** The id of one sign-in: a UUID in lower case. Branded so that no other string can take its place. */
export type SessionId = string & { readonly __brand: 'SessionId' };

const LOWER_CASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether a value is a sign-in id, see {@link SessionId}. */
export function isSessionId(value: unknown): value is SessionId {
  return typeof value === 'string' && LOWER_CASE_UUID.test(value);
}

/**
 * One sign-in: its token, and an id new on every sign-in (null for one stored before ids existed, or
 * whose stored id is not one).
 */
export interface Session {
  token: string;
  id: SessionId | null;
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
    private readonly newId: () => string = () => globalThis.crypto.randomUUID().toLowerCase(),
  ) {}

  current(): Session | null {
    const token = this.storage.getItem(TOKEN_KEY);
    if (token === null) return null;
    const id = this.storage.getItem(SESSION_KEY);
    return { token, id: isSessionId(id) ? id : null };
  }

  /** Throws a RangeError, storing nothing, when the id source gives something other than a UUID. */
  signIn(token: string): Session {
    const id = this.newId();
    if (!isSessionId(id)) throw new RangeError(`not a sign-in id (a UUID in lower case): ${id}`);
    this.storage.setItem(SESSION_KEY, id);
    this.storage.setItem(TOKEN_KEY, token);
    return { token, id };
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
