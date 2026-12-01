import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  HttpTransport,
  TransportError,
  type Profile,
  type Session,
} from '@fieldsync/sync-core';
import type { RenewOutcome } from '../_lib/sync-context';
import { API, sessions } from './browser';
import type { Opened } from './open-client';

/**
 * A token a request can carry in its `Authorization` header: a header value is a byte string without
 * NUL, CR or LF (Fetch Standard, "header value"), which `fetch` refuses to send otherwise.
 */
const SENDABLE_TOKEN = /^[^\0\r\n\u0100-\uffff]+$/;

/** What a failed check of the token tells the user: the server's answer, or that none came. */
function outcomeOf(err: unknown): Exclude<RenewOutcome, 'renewed'> {
  if (!(err instanceof TransportError)) return 'unreachable';
  if (err.code === 'CLIENT_UPDATE_REQUIRED') return 'update-required';
  if (err.status === 401 || err.status === 403) return 'refused';
  if (err.status === 429 || err.status === 503) return 'busy';
  return 'failed';
}

/**
 * Signs the same user in again with a new token, into the database open now, so the changes queued
 * in it are sent with the new token instead of being deleted by a sign-out. The token must sign in
 * the user whose profile this database keeps (`/me`); a token of another user, or a database that
 * never learned its user, is refused. `stillOpen` says whether `current` is still the session's
 * database once the token is checked. On success the renewed session is returned, which the app
 * then opens (here and, through `localStorage`, in the other tabs).
 */
export async function renewSession(
  token: string,
  current: Opened,
  session: Session,
  stillOpen: () => boolean,
): Promise<Exclude<RenewOutcome, 'renewed'> | Session> {
  const known = current.client.profile;
  if (known === null) return 'unknown-user';
  // A token no header can carry cannot be anyone's, and fetch would refuse it like a failed connection.
  if (!SENDABLE_TOKEN.test(token)) return 'refused';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_REQUEST_TIMEOUT_MS);
  let profile: Profile;
  try {
    profile = await new HttpTransport(API, token).me({ signal: controller.signal });
  } catch (err) {
    return outcomeOf(err);
  } finally {
    clearTimeout(timer);
  }
  if (profile.id !== known.id) return 'other-user';
  // Signed out, or signed in again in another tab, while the token was checked.
  const stored = sessions().current();
  if (!stillOpen() || stored?.token !== session.token || stored.id !== session.id) return 'unavailable';
  return sessions().renew(token, current.name);
}
