import type { SyncClient } from '@fieldsync/sync-core';
import { renewSession } from '../app/_session/renew';
import { sessions } from '../app/_session/browser';
import type { Opened } from '../app/_session/open-client';

const USER = 'u0000000-0000-4000-8000-000000000001';
const DATABASE = `fieldsync-${'a'.repeat(64)}`;

/** The open database of the user, as far as renewing reads it. */
function opened(profileId: string | null = USER): Opened {
  const profile = profileId === null ? null : { id: profileId, role: 'technician' as const, sites: [] };
  return { name: DATABASE, client: { profile } as unknown as SyncClient, storage: {} as Opened['storage'] };
}

/** `fetch` answering `/me` once, as the server would. */
function answer(status: number, body: unknown, problem = status >= 400) {
  const fetch = jest.fn(() =>
    Promise.resolve({
      ok: status < 400,
      status,
      // The part of `Headers` the transport reads: `get` gives null for a header that is absent.
      headers: {
        get: (name: string) =>
          name === 'content-type' ? (problem ? 'application/problem+json' : 'application/json') : null,
      },
      json: () => Promise.resolve(body),
    }),
  );
  Object.defineProperty(globalThis, 'fetch', { value: fetch, configurable: true, writable: true });
  return fetch;
}

beforeEach(() => localStorage.clear());

describe('signing in again with a new token', () => {
  it('renews the session into the open database when the token signs in the same user', async () => {
    const session = sessions().signIn('old-token');
    answer(200, { id: USER, role: 'technician', sites: [] });
    const renewed = await renewSession('new-token', opened(), session, () => true);
    expect(renewed).toMatchObject({ token: 'new-token', database: DATABASE });
    expect(sessions().current()).toEqual(renewed);
  });

  it.each([
    [401, 'UNAUTHORIZED', 'refused'],
    [403, 'FORBIDDEN', 'refused'],
    [429, 'TOO_MANY_REQUESTS', 'busy'],
    [503, 'TRANSIENT', 'busy'],
    [503, 'SERVER_UPDATE_REQUIRED', 'busy'],
    [400, 'CLIENT_UPDATE_REQUIRED', 'update-required'],
    [500, 'INTERNAL', 'failed'],
  ])('tells an answer %i %s apart: %s, and keeps the session', async (status, code, outcome) => {
    const session = sessions().signIn('old-token');
    answer(status, { code, detail: 'refused' });
    await expect(renewSession('new-token', opened(), session, () => true)).resolves.toBe(outcome);
    expect(sessions().current()).toEqual(session);
  });

  it('says no answer came when the request fails', async () => {
    const session = sessions().signIn('old-token');
    Object.defineProperty(globalThis, 'fetch', {
      value: jest.fn(() => Promise.reject(new TypeError('Failed to fetch'))),
      configurable: true,
      writable: true,
    });
    await expect(renewSession('new-token', opened(), session, () => true)).resolves.toBe('unreachable');
  });

  it('refuses, without a request, a token no header can carry', async () => {
    const session = sessions().signIn('old-token');
    const fetch = answer(200, { id: USER, role: 'technician', sites: [] });
    await expect(renewSession('токен', opened(), session, () => true)).resolves.toBe('refused');
    await expect(renewSession('new\ntoken', opened(), session, () => true)).resolves.toBe('refused');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('checks a token any header can carry, with spaces or Latin-1 letters too', async () => {
    const session = sessions().signIn('old-token');
    const fetch = answer(401, { code: 'UNAUTHORIZED', detail: 'refused' });
    for (const token of ['new token', 'café-token']) {
      await expect(renewSession(token, opened(), session, () => true)).resolves.toBe('refused');
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('refuses a token of another user, and a database that never learned its user', async () => {
    const session = sessions().signIn('old-token');
    answer(200, { id: 'u0000000-0000-4000-8000-000000000002', role: 'technician', sites: [] });
    await expect(renewSession('new-token', opened(), session, () => true)).resolves.toBe('other-user');
    await expect(renewSession('new-token', opened(null), session, () => true)).resolves.toBe('unknown-user');
    expect(sessions().current()).toEqual(session);
  });

  it('gives up when the session changed while the token was checked', async () => {
    const session = sessions().signIn('old-token');
    answer(200, { id: USER, role: 'technician', sites: [] });
    await expect(renewSession('new-token', opened(), session, () => false)).resolves.toBe('unavailable');
    sessions().signIn('someone-else');
    await expect(renewSession('new-token', opened(), session, () => true)).resolves.toBe('unavailable');
  });
});
