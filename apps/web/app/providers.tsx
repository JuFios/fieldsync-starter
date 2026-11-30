'use client';

// The shared mutators check strings with String.prototype.isWellFormed (ES2024), which browsers that
// Next.js 14 supports by default (Safari 12+, Chrome 64+) may lack. Next.js does not polyfill it, so
// the specific polyfill is imported here, before the sync client is created.
import 'core-js/stable/string/is-well-formed';
import { ArrowRight, LogOut, RotateCw, Sparkles, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  BrowserSession,
  BrowserTabs,
  databaseOf,
  DEFAULT_REQUEST_TIMEOUT_MS,
  deleteSyncDatabases,
  HttpTransport,
  IdbSyncStorage,
  LocalSchemaTooNew,
  localStorageLegacy,
  queueLockName,
  sessionAfter,
  SyncClient,
  TransportError,
  type Profile,
  type Session,
  type StorageClosedReason,
} from '@fieldsync/sync-core';
import { useAppUpdate } from './use-app-update';
import { ClientContext, ReloadContext, RenewContext, type RenewOutcome } from './sync-context';
import { Brand, CenteredCard, Page, Waiting } from './ui';

const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

/** Who is signed in, as stored in this browser (`localStorage` exists only there). */
const sessions = () => new BrowserSession(localStorage);

/** The Web Locks of the browser, where it has them (every browser Next.js supports but old Safari). */
const browserLocks = () => (typeof navigator !== 'undefined' ? navigator.locks : undefined);

/**
 * Runs `work` while no tab of the browser can queue a change in the database `name` (see
 * `queueLockName`); without Web Locks, at once.
 */
function withQueueClosed<T>(name: string, work: () => Promise<T>): Promise<T> {
  const locks = browserLocks();
  return locks ? locks.request(queueLockName(name), work).then((done) => done) : work();
}

/** Whether `count` unsynced changes (null: unknown) are what the user agreed to lose (`agreed`). */
function agreedTo(count: number | null, agreed: number): boolean {
  return count === null ? agreed === Infinity : count <= agreed;
}

/**
 * Why the app cannot work right now, other than being signed out. `blocked` passes: the other tab
 * keeps an older local schema open, and the app goes on once it is closed. `outdated`: this app is
 * older than the data on the device, which it leaves as it is for the current app.
 */
type Problem = 'storage' | 'superseded' | 'blocked' | 'outdated';

/** What each problem means for the user; the ones a reload solves come with a Reload button. */
const PROBLEMS = {
  storage:
    'This browser does not let FieldSync keep data on this device (private mode, or storage turned off), so it cannot work. Use a normal window, or allow site data.',
  blocked: 'FieldSync is open in another tab with an older version. Close that tab to continue.',
  outdated:
    'This device has data from a newer version of FieldSync. Reload to get that version; your changes are kept.',
  superseded:
    'A newer version of FieldSync is open in another tab. Reload this page to continue; your changes are kept.',
} as const satisfies Record<Problem, string>;

export function Providers({ children }: { children: ReactNode }) {
  const [client, setClient] = useState<SyncClient | null>(null);
  // Undefined until localStorage was read (it exists only in the browser).
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  // The session this tab last left, by signing out or told of a sign-out: reading it again is a late
  // read of that sign-out, not a new sign-in (see `sessionAfter`).
  const left = useRef<Session | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  // While signing out reads what is not synced yet.
  const [signingOut, setSigningOut] = useState(false);
  // The open database of the session (its name, its storage and its client), for signing out.
  const opened = useRef<{ name: string; client: SyncClient; storage: IdbSyncStorage } | null>(null);

  useEffect(() => {
    setSession(sessions().current());
  }, []);

  // One session per browser: signing out deletes the data of everyone signed in, so a tab must not
  // let a second user sign in while another tab holds a session. A tab that shows the sign-in form
  // takes up a session signed in in another tab, as a reload would (MDN: the `storage` event reaches
  // the other documents of the origin).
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

  // Another tab signed the user in again with a new token into the database this tab has open (see
  // `renew`): this tab goes on with it too. Compared on the token as well as the id, since the
  // other tab's writes to localStorage may be read in between.
  useEffect(() => {
    if (!session) return;
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== localStorage) return;
      const stored = sessions().current();
      if (stored?.database === undefined || stored.database !== opened.current?.name) return;
      if (stored.id !== session.id || stored.token !== session.token) setSession(stored);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [session]);

  useEffect(() => {
    if (session === undefined) return;
    if (session === null) {
      // Nobody is signed in: no user's data may stay in the browser. This also finishes a sign-out
      // that a closed page interrupted after removing the token. A tab that learned of a sign-out
      // late may run this after the user signed in again in another tab: what is stored decides,
      // right before deleting, and that session is taken up instead. What this tab left does not
      // count: still reading it is the sign-out not having reached this tab's localStorage yet.
      let stopped = false;
      const now = () => sessionAfter(left.current, sessions().current());
      void deleteSyncDatabases({ signedOut: () => now() === null })
        .then((deleted) => {
          if (!deleted && !stopped) setSession(now());
        })
        .catch(() => {
          if (!stopped) setProblem('storage');
        });
      return () => {
        stopped = true;
      };
    }
    const { token } = session;
    // Everything this effect starts is stopped by its cleanup: on unmount, and before it runs again
    // for another session. Opening is asynchronous, so a cleanup that comes first is remembered and the
    // late result closed at once.
    let stopped = false;
    let mine: { name: string; client: SyncClient; storage: IdbSyncStorage } | undefined;
    const unblocked = () => setProblem((current) => (current === 'blocked' ? null : current));
    const onOnline = () => void mine?.client.sync();
    const onClosed = (reason: StorageClosedReason) => {
      if (stopped) return;
      if (reason === 'deleted') {
        // Signed out in another tab: that tab removed the token and deletes the database. This tab
        // may learn of it late (suspended, or busy), after the user signed in again; signed out
        // here too, it takes up that session then (see above), with a database of the same token
        // created anew once the deletion is through.
        left.current = session;
        setSession(null);
      } else {
        // Without its storage the client can do nothing, but it would keep leading the user's tabs
        // (its lock and its stream): disposed, it lets a tab that can sync take over.
        mine?.client.dispose();
        setProblem(reason === 'superseded' ? 'superseded' : 'storage');
      }
    };
    void (async () => {
      try {
        // One database per user: the one this sign-in took over, or the one named after its token.
        // Nothing of the original client's localStorage entries is taken (they may be another
        // user's); they are removed once the database exists.
        const name = await databaseOf(session);
        const storage = await IdbSyncStorage.open(name, {
          legacy: localStorageLegacy(localStorage),
          // Changes are queued holding the queue's lock shared, so signing out can count them for sure.
          locks: browserLocks(),
          onClosed,
          onBlocked: () => {
            if (!stopped) setProblem('blocked');
          },
        });
        // The open is through; a newer app may have closed the database again meanwhile.
        unblocked();
        if (stopped) {
          storage.close();
          return;
        }
        // Ask the browser not to evict the queue under storage pressure (it decides; Firefox asks
        // the user). Best-effort storage keeps working without it.
        void navigator.storage?.persist?.().catch(() => false);
        // The user's tabs share the database; the one that leads talks to the server and keeps the
        // notification stream open (with the token in a header), the others follow it.
        const c = new SyncClient({ transport: new HttpTransport(API, token), storage, tabs: new BrowserTabs(name) });
        mine = { name, client: c, storage };
        opened.current = mine;
        // The pages (and sign-out, which must know what is not synced) get the client once it has
        // loaded the stored state; until then they would show an empty queue.
        void c.ready.then(() => {
          if (!stopped) setClient(c);
        });
        void c.sync();
        // Back online: sync now instead of waiting for the backoff delay.
        window.addEventListener('online', onOnline);
      } catch (err) {
        // A newer app upgraded the database: this one is out of date. Otherwise IndexedDB is
        // unavailable (some private modes) or refused: the app cannot keep any work.
        if (!stopped) setProblem(err instanceof LocalSchemaTooNew ? 'outdated' : 'storage');
      }
    })();
    return () => {
      stopped = true;
      unblocked();
      window.removeEventListener('online', onOnline);
      setClient(null);
      if (mine) {
        if (opened.current === mine) opened.current = null;
        mine.client.dispose();
        mine.storage.close();
      }
    };
  }, [session]);

  const signOut = useCallback(() => {
    const current = opened.current;
    if (!current || !session || signingOut) return;
    setSigningOut(true);
    void (async () => {
      // How many unsynced changes the user agreed to lose: Infinity once they agreed without a count.
      let agreed = 0;
      for (;;) {
        // Counted as stored, not as this tab last heard: another tab may have queued a change it has
        // not been told of yet. A queue that cannot be read may hold anything. Asked without the
        // lock: the question may stay open for long, and the other tabs go on meanwhile.
        const unsynced = await current.client.unsyncedCount().catch(() => null);
        if (!agreedTo(unsynced, agreed)) {
          const question =
            unsynced === null
              ? 'FieldSync cannot tell whether changes are not synced yet; any would be lost. Sign out?'
              : `${unsynced} changes are not synced yet and will be lost. Sign out?`;
          if (!window.confirm(question)) return;
          agreed = unsynced ?? Infinity;
        }
        // From the count to the deletion no tab queues a change: one queued since the question asks
        // it again, with the new count.
        const finished = await withQueueClosed(current.name, async () => {
          if (!agreedTo(await current.client.unsyncedCount().catch(() => null), agreed)) return false;
          // Another sign-in may have replaced this session while the user was asked.
          const stored = sessions().current();
          if (stored?.token !== session.token || stored?.id !== session.id) return true;
          // The token goes first: a page closed before the deletion finishes deletes the data on its
          // next start, since nobody is signed in then. Other tabs close the database when the
          // deletion asks them to; the lock is held until it is through, so none of them queues a
          // change into the database being deleted.
          sessions().signOut();
          left.current = session;
          current.client.dispose();
          current.storage.close();
          setSession(null);
          await deleteSyncDatabases({ signedOut: () => sessionAfter(left.current, sessions().current()) === null });
          return true;
        });
        if (finished) return;
      }
    })()
      .catch(() => setProblem('storage'))
      .finally(() => setSigningOut(false));
  }, [session, signingOut]);

  /**
   * Signs the same user in again with a new token, into the database open now, so the changes queued
   * in it are sent with the new token instead of being deleted by a sign-out. The token must sign in
   * the user whose profile this database keeps (`/me`); a token of another user, or a database that
   * never learned its user, is refused. The session is then renewed, which reopens the database with
   * the new token here and in the other tabs.
   */
  const renew = useCallback(
    async (token: string): Promise<RenewOutcome> => {
      const current = opened.current;
      if (!current || !session) return 'unavailable';
      const known = current.client.profile;
      if (known === null) return 'unknown-user';
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), DEFAULT_REQUEST_TIMEOUT_MS);
      let profile: Profile;
      try {
        profile = await new HttpTransport(API, token).me({ signal: controller.signal });
      } catch (err) {
        return err instanceof TransportError && (err.status === 401 || err.status === 403) ? 'refused' : 'failed';
      } finally {
        clearTimeout(timer);
      }
      if (profile.id !== known.id) return 'other-user';
      // Signed out, or signed in again in another tab, while the token was checked.
      const stored = sessions().current();
      if (opened.current !== current || stored?.token !== session.token || stored.id !== session.id) {
        return 'unavailable';
      }
      setSession(sessions().renew(token, current.name));
      return 'renewed';
    },
    [session],
  );

  const { update, reload } = useAppUpdate();
  const reloadButton = (
    <button type="button" className="btn btn-primary" onClick={() => void reload()}>
      <RotateCw aria-hidden="true" />
      Reload
    </button>
  );

  if (problem !== null) {
    return (
      <CenteredCard>
        <div role="alert" className="space-y-5">
          <span aria-hidden="true" className="grid size-10 place-items-center rounded-full bg-amber-50 text-amber-600">
            <TriangleAlert className="size-5" />
          </span>
          <p className="text-sm leading-relaxed text-zinc-700">{PROBLEMS[problem]}</p>
          {problem !== 'storage' && problem !== 'blocked' && reloadButton}
        </div>
      </CenteredCard>
    );
  }
  if (session === undefined) {
    return (
      <CenteredCard>
        <Waiting>Starting FieldSync…</Waiting>
      </CenteredCard>
    );
  }
  if (session === null) {
    return (
      <CenteredCard>
        <form
          className="space-y-6"
          onSubmit={(e) => {
            e.preventDefault();
            const value = new FormData(e.currentTarget).get('token');
            if (typeof value === 'string' && value) {
              // Someone signed in in another tab meanwhile: that session is taken up, not replaced (one
              // session per browser, see above).
              const stored = sessionAfter(left.current, sessions().current());
              left.current = null;
              setSession(stored ?? sessions().signIn(value));
            }
          }}
        >
          <div className="space-y-3">
            <Brand large />
            <h1 className="text-2xl font-semibold tracking-tight">FieldSync</h1>
            <p className="text-sm leading-relaxed text-zinc-500">
              Enter an access token (demo: admin-token, tech-a-token, tech-b-token).
            </p>
          </div>
          <label className="block">
            <span className="field-label">Access token</span>
            <input name="token" placeholder="token" autoComplete="off" className="field" />
          </label>
          <button type="submit" className="btn btn-primary w-full">
            Sign in
            <ArrowRight aria-hidden="true" />
          </button>
        </form>
      </CenteredCard>
    );
  }

  return (
    <ReloadContext.Provider value={() => void reload()}>
      <RenewContext.Provider value={renew}>
        <ClientContext.Provider value={client}>
          <header className="sticky top-0 z-10 border-b border-zinc-200/70 bg-white/80 backdrop-blur-md">
            <div className="mx-auto flex h-14 w-full max-w-3xl items-center justify-between px-4 sm:px-6">
              <span className="flex items-center gap-2.5 text-[15px] font-semibold tracking-tight">
                <Brand />
                FieldSync
              </span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={signOut}
                disabled={client === null || signingOut}
              >
                <LogOut aria-hidden="true" />
                {signingOut ? 'Signing out…' : 'Sign out'}
              </button>
            </div>
          </header>
          <Page>
            {update !== 'current' && (
              <div
                aria-live="polite"
                className="mb-6 flex flex-wrap items-center gap-x-4 gap-y-3 rounded-xl border border-indigo-200 bg-indigo-50/70 px-4 py-3 text-sm text-indigo-900"
              >
                <Sparkles aria-hidden="true" className="size-4 shrink-0 text-indigo-500" />
                <span className="min-w-0 flex-1">
                  {update === 'ready'
                    ? 'A new version of FieldSync is ready.'
                    : 'FieldSync was updated in another tab; this page still runs the previous version.'}
                </span>
                {reloadButton}
              </div>
            )}
            {children}
          </Page>
        </ClientContext.Provider>
      </RenewContext.Provider>
    </ReloadContext.Provider>
  );
}
