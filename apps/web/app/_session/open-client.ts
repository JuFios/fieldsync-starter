import {
  BrowserTabs,
  databaseOf,
  HttpTransport,
  IdbSyncStorage,
  LocalSchemaTooNew,
  localStorageLegacy,
  SyncClient,
  type Session,
  type StorageClosedReason,
} from '@fieldsync/sync-core';
import { API, browserLocks, sessions, signedOutOf } from './browser';

/**
 * Why the app cannot work right now, other than being signed out. `storage`: the browser lets the app
 * keep no data. `blocked` passes: the other tab keeps an older local schema open, and the app goes on
 * once it is closed. `outdated`: this app is older than the data on the device, which it leaves as it
 * is for the current app. `closed`: the browser closed the open database (its site data was cleared,
 * or a disk error), which a reload opens again.
 */
export type Problem = 'storage' | 'superseded' | 'blocked' | 'outdated' | 'closed';

/** The open database of a session: its name, its storage and its client. */
export interface Opened {
  name: string;
  client: SyncClient;
  storage: IdbSyncStorage;
}

/** What opening a session's database tells the app. */
export interface OpenEvents {
  /** The database and its client exist (sign-out and renewal work on them). */
  opened(opened: Opened): void;
  /**
   * The client has loaded the stored state: the pages (and sign-out, which must know what is not
   * synced) get it now; before, they would show an empty queue.
   */
  ready(client: SyncClient): void;
  problem(problem: Problem): void;
  /** The database is open, so a `blocked` problem is over. */
  unblocked(): void;
  /** Another tab signed out: it removed the token and deletes the database. */
  signedOutElsewhere(): void;
}

/**
 * Opens the database of `session` and starts its client. Opening is asynchronous, so a stop that
 * comes first is remembered and the late result closed at once. Returns the stop, which closes
 * whatever was opened and returns it.
 */
export function openClient(session: Session, events: OpenEvents): () => Opened | undefined {
  let stopped = false;
  let mine: Opened | undefined;
  const onNetworkChange = () => void mine?.client.sync();
  const onClosed = (reason: StorageClosedReason) => {
    if (stopped) return;
    if (reason === 'deleted') {
      // This tab may learn of the sign-out late (suspended, or busy), after the user signed in again;
      // signed out here too, it takes up that session then, with a database of the same token created
      // anew once the deletion is through.
      events.signedOutElsewhere();
    } else {
      // Without its storage the client can do nothing, but it would keep leading the user's tabs
      // (its lock and its stream): disposed, it lets a tab that can sync take over.
      mine?.client.dispose();
      events.problem(reason === 'superseded' ? 'superseded' : 'closed');
    }
  };
  void (async () => {
    try {
      // One database per user: the one this sign-in took over, or the one named after its token.
      // Nothing of the original client's localStorage entries is taken (they may be another user's);
      // they are removed once the database exists.
      const name = await databaseOf(session);
      if (stopped) return;
      const storage = await IdbSyncStorage.open(name, {
        legacy: localStorageLegacy(localStorage),
        // Changes are queued holding the queue's lock shared, so signing out can count them for sure.
        locks: browserLocks(),
        onClosed,
        onBlocked: () => {
          if (!stopped) events.problem('blocked');
        },
      });
      // The open is through; a newer app may have closed the database again meanwhile.
      events.unblocked();
      // Another tab may have signed out after this one read the session and deleted the database
      // before this open, which then created it anew: no client fills it with the data of a user who
      // signed out, and the database goes again (this tab may have left the session meanwhile, after
      // its deletion of the databases listed none such). A sign-out that has not reached this tab's
      // `localStorage` yet is told by its `storage` event instead (see `useSyncSession`).
      let out: boolean;
      try {
        out = await signedOutOf(name, sessions().current());
      } catch (err) {
        storage.close();
        throw err;
      }
      if (out || stopped) {
        storage.close();
        if (out) {
          // Its user signed out, so it goes as the sign-out's deletion would have it; a failure here is
          // left to the deletion of the signed-out tab (see `useSyncSession`), which runs next.
          void IdbSyncStorage.delete(name).catch(() => undefined);
          if (!stopped) events.signedOutElsewhere();
        }
        return;
      }
      // Ask the browser not to evict the queue under storage pressure (it decides; Firefox asks the
      // user). Best-effort storage keeps working without it.
      void navigator.storage?.persist?.().catch(() => false);
      // The user's tabs share the database; the one that leads talks to the server and keeps the
      // notification stream open (with the token in a header), the others follow it.
      const client = new SyncClient({
        transport: new HttpTransport(API, session.token),
        storage,
        tabs: new BrowserTabs(name),
      });
      mine = { name, client, storage };
      events.opened(mine);
      void client.ready.then(() => {
        if (!stopped) events.ready(client);
      });
      void client.sync();
      // Back online: sync now instead of waiting for the backoff delay. Offline: the sync fails at once
      // and the status says so, instead of when the lost stream is noticed.
      window.addEventListener('online', onNetworkChange);
      window.addEventListener('offline', onNetworkChange);
    } catch (err) {
      // A newer app upgraded the database: this one is out of date. Otherwise IndexedDB is
      // unavailable (some private modes) or refused: the app cannot keep any work.
      if (!stopped) events.problem(err instanceof LocalSchemaTooNew ? 'outdated' : 'storage');
    }
  })();
  return () => {
    stopped = true;
    events.unblocked();
    window.removeEventListener('online', onNetworkChange);
    window.removeEventListener('offline', onNetworkChange);
    if (mine) {
      mine.client.dispose();
      mine.storage.close();
    }
    return mine;
  };
}
