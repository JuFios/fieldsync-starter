'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  databaseOf,
  deleteSyncDatabases,
  IdbSyncStorage,
  sessionAfter,
  type Session,
  type SyncClient,
} from '@fieldsync/sync-core';
import type { RenewOutcome } from '../_lib/sync-context';
import { sessions, signedOutOf } from './browser';
import { openClient, type Opened, type Problem } from './open-client';
import { renewSession } from './renew';
import { signOutOf } from './sign-out';

/** The signed-in user's session in this tab, its sync client, and what the user can do with it. */
export interface SyncSession {
  /** Undefined until `localStorage` was read (it exists only in the browser); null when signed out. */
  session: Session | null | undefined;
  /** The session's client once it has loaded its stored state; null until then. */
  client: SyncClient | null;
  problem: Problem | null;
  signingOut: boolean;
  signIn: (token: string) => void;
  signOut: () => void;
  renew: (token: string) => Promise<RenewOutcome>;
}

/**
 * The session of this tab and the database and client it opens. One session per browser: signing
 * out deletes the data of everyone signed in, so a tab must not let a second user sign in while
 * another tab holds a session.
 */
export function useSyncSession(): SyncSession {
  const [client, setClient] = useState<SyncClient | null>(null);
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  // The session this tab last left, by signing out or told of a sign-out: reading it again is a late
  // read of that sign-out, not a new sign-in (see `sessionAfter`).
  const left = useRef<Session | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  // While signing out reads what is not synced yet.
  const [signingOut, setSigningOut] = useState(false);
  // The open database of the session, for signing out and signing in again.
  const opened = useRef<Opened | null>(null);

  useEffect(() => {
    try {
      setSession(sessions().current());
    } catch {
      // The browser lets this site keep no data: `localStorage` throws a SecurityError where site data
      // is blocked, or is null where storage is turned off. IndexedDB is refused the same way.
      setProblem('storage');
    }
  }, []);

  // A tab that shows the sign-in form takes up a session signed in in another tab, as a reload would
  // (MDN: the `storage` event reaches the other documents of the origin).
  useEffect(() => {
    if (session !== null) return;
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== localStorage) return;
      const now = sessionAfter(left.current, sessions().current());
      if (now) setSession(now);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [session]);

  // Follows the session stored in `localStorage` (MDN: the `storage` event reaches the other documents
  // of the origin). Another tab signed the user in again with a new token into the database of this
  // tab's session (see `renew`): this tab goes on with it too. Matched by the session's database, not
  // by the database this tab has open: one still opening (or blocked by another tab) would miss the
  // renewal for good, and then neither sign in again nor sign out, since both see the session changed.
  // Taken up once the token changed: a renewal always changes it and writes it last, so a read between
  // the other tab's writes (a new id, the old token) is not taken for the renewed session, which would
  // reopen the database with a token the server refuses. Nobody signed in, or a sign-in into another
  // database: another tab signed out, and this tab leaves the session as when the deletion closes its
  // database, also when it holds none (still opening, or open after the deletion, which created it
  // anew). Checked once on start too, for a change written before the listener was added.
  useEffect(() => {
    if (!session) return;
    let stopped = false;
    const database = databaseOf(session);
    const check = () => {
      const stored = sessions().current();
      void database.then(
        async (name) => {
          const out = await signedOutOf(name, stored);
          if (stopped) return;
          if (out) {
            stopped = true;
            left.current = session;
            setSession(null);
          } else if (stored && stored.token !== session.token) {
            setSession(stored);
          }
        },
        // The name cannot be made without Web Crypto; opening the database fails the same way and
        // reports it (see `openClient`).
        () => undefined,
      );
    };
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea === localStorage) check();
    };
    window.addEventListener('storage', onStorage);
    check();
    return () => {
      stopped = true;
      window.removeEventListener('storage', onStorage);
    };
  }, [session]);

  useEffect(() => {
    if (session === undefined) return;
    if (session === null) {
      // Nobody is signed in: no user's data may stay in the browser. This also finishes a sign-out
      // that a closed page interrupted after removing the token. A tab that learned of a sign-out late
      // may run this after the user signed in again in another tab: what is stored decides, right
      // before deleting, and that session is taken up instead. What this tab left does not count:
      // still reading it is the sign-out not having reached this tab's localStorage yet. The session
      // taken up keeps its own database; the one of the session this tab left goes, if it is another:
      // this tab may have created it anew after the sign-out deleted it (see `openClient`).
      let stopped = false;
      const now = () => sessionAfter(left.current, sessions().current());
      void deleteSyncDatabases({ signedOut: () => now() === null })
        .then(async (deleted) => {
          if (deleted || stopped) return;
          const next = now();
          const previous = left.current;
          if (previous && next) {
            const [gone, kept] = await Promise.all([databaseOf(previous), databaseOf(next)]);
            // A tab that still holds it closes it when the deletion asks (and leaves that session).
            if (gone !== kept) void IdbSyncStorage.delete(gone).catch(() => setProblem('storage'));
          }
          if (!stopped) setSession(next);
        })
        .catch(() => {
          if (!stopped) setProblem('storage');
        });
      return () => {
        stopped = true;
      };
    }
    // Stopped by the cleanup: on unmount, and before this runs again for another session.
    const stop = openClient(session, {
      opened: (o) => {
        opened.current = o;
      },
      ready: setClient,
      problem: setProblem,
      unblocked: () => setProblem((current) => (current === 'blocked' ? null : current)),
      signedOutElsewhere: () => {
        left.current = session;
        setSession(null);
      },
    });
    return () => {
      const closed = stop();
      setClient(null);
      if (closed && opened.current === closed) opened.current = null;
    };
  }, [session]);

  const signIn = useCallback((token: string) => {
    // Someone signed in in another tab meanwhile: that session is taken up, not replaced.
    const stored = sessionAfter(left.current, sessions().current());
    left.current = null;
    setSession(stored ?? sessions().signIn(token));
  }, []);

  const signOut = useCallback(() => {
    const current = opened.current;
    if (!current || !session || signingOut) return;
    setSigningOut(true);
    signOutOf(current, session, {
      confirm: (question) => window.confirm(question),
      left: () => {
        left.current = session;
        setSession(null);
      },
      signedOut: () => sessionAfter(left.current, sessions().current()) === null,
    })
      .catch(() => setProblem('storage'))
      .finally(() => setSigningOut(false));
  }, [session, signingOut]);

  const renew = useCallback(
    async (token: string): Promise<RenewOutcome> => {
      const current = opened.current;
      if (!current || !session) return 'unavailable';
      const renewed = await renewSession(token, current, session, () => opened.current === current);
      if (typeof renewed === 'string') return renewed;
      setSession(renewed);
      return 'renewed';
    },
    [session],
  );

  return { session, client, problem, signingOut, signIn, signOut, renew };
}
