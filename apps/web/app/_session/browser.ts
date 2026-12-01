import { BrowserSession, databaseOf, queueLockName, type Session } from '@fieldsync/sync-core';

export const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

/**
 * Whether a request can carry `token` in its `Authorization` header: a header value is a byte string
 * without NUL, CR or LF (Fetch Standard, "header value"), which `fetch` refuses to send otherwise, as
 * if the network failed.
 */
export function isSendableToken(token: string): boolean {
  return /^[^\0\r\n\u0100-\uffff]+$/.test(token);
}

/** Who is signed in, as stored in this browser (`localStorage` exists only there). */
export const sessions = () => new BrowserSession(localStorage);

/**
 * Whether a tab whose session keeps its data in the database `database` is signed out, given the
 * session `stored` now: nobody is signed in, or a sign-in since uses another database (one made after
 * a sign-out this tab was not told of). A renewal keeps the database, so it is not one, nor is a read
 * between its writes.
 */
export async function signedOutOf(database: string, stored: Session | null): Promise<boolean> {
  return stored === null || (await databaseOf(stored)) !== database;
}

/** The Web Locks of the browser, where it has them (every browser Next.js supports but old Safari). */
export const browserLocks = () => (typeof navigator !== 'undefined' ? navigator.locks : undefined);

/**
 * Runs `work` while no tab of the browser can queue a change in the database `name` (see
 * `queueLockName`); without Web Locks, at once.
 */
export function withQueueClosed<T>(name: string, work: () => Promise<T>): Promise<T> {
  const locks = browserLocks();
  return locks ? locks.request(queueLockName(name), work).then((done) => done) : work();
}
