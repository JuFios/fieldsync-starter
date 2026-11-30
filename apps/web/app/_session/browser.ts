import { BrowserSession, queueLockName } from '@fieldsync/sync-core';

export const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

/** Who is signed in, as stored in this browser (`localStorage` exists only there). */
export const sessions = () => new BrowserSession(localStorage);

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
