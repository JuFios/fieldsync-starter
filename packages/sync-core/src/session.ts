import { DATABASE_PREFIX, databaseNameFor } from './namespace';
import { isLowerCaseUuid } from './types';

/** Where the web app keeps who is signed in (`localStorage`): the token, and the id of its sign-in. */
const TOKEN_KEY = 'fs_token';
const SESSION_KEY = 'fs_session';
const DATABASE_KEY = 'fs_database';

/** A client database's name as {@link databaseNameFor} makes it. */
const DATABASE_NAME = new RegExp(`^${DATABASE_PREFIX}[0-9a-f]{64}$`);

/** The id of one sign-in: a UUID in lower case. Branded so that no other string can take its place. */
export type SessionId = string & { readonly __brand: 'SessionId' };

/** Whether a value is a sign-in id, see {@link SessionId}. */
export function isSessionId(value: unknown): value is SessionId {
  return isLowerCaseUuid(value);
}

/**
 * One sign-in: its token, and an id new on every sign-in (null for one stored before ids existed, or
 * whose stored id is not one). `database` names the local database of a sign-in that took over the
 * one of an earlier token of the same user (see {@link BrowserSession.renew}); absent, the sign-in
 * uses the database named after its token.
 */
export interface Session {
  token: string;
  id: SessionId | null;
  database?: string;
}

/** The local database of a session: the one it took over, or the one named after its token. */
export function databaseOf(session: Session): Promise<string> {
  return session.database === undefined ? databaseNameFor(session.token) : Promise.resolve(session.database);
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
    const database = this.storage.getItem(DATABASE_KEY);
    return {
      token,
      id: isSessionId(id) ? id : null,
      ...(database !== null && DATABASE_NAME.test(database) ? { database } : {}),
    };
  }

  /** Throws a RangeError, storing nothing, when the id source gives something other than a UUID. */
  signIn(token: string): Session {
    const id = this.nextId();
    this.storage.setItem(SESSION_KEY, id);
    this.storage.removeItem(DATABASE_KEY);
    this.storage.setItem(TOKEN_KEY, token);
    return { token, id };
  }

  /**
   * Signs the same user in again with a new token (an administrator replaced theirs), keeping the
   * local database of the session it replaces, so the changes queued there are sent with the new
   * token. The caller checks that the token signs in the user that database belongs to. A new
   * sign-in id, so other tabs take the session up. The token is written last, as in {@link signIn}.
   */
  renew(token: string, database: string): Session {
    if (!DATABASE_NAME.test(database)) throw new RangeError(`not a client database: ${database}`);
    const id = this.nextId();
    this.storage.setItem(SESSION_KEY, id);
    this.storage.setItem(DATABASE_KEY, database);
    this.storage.setItem(TOKEN_KEY, token);
    return { token, id, database };
  }

  /** The token goes first: without it, nobody is signed in, whatever is left of the rest. */
  signOut(): void {
    this.storage.removeItem(TOKEN_KEY);
    this.storage.removeItem(SESSION_KEY);
    this.storage.removeItem(DATABASE_KEY);
  }

  private nextId(): SessionId {
    const id = this.newId();
    if (!isSessionId(id)) throw new RangeError(`not a sign-in id (a UUID in lower case): ${id}`);
    return id;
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
