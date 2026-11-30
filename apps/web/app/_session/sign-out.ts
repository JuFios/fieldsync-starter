import { deleteSyncDatabases, type Session } from '@fieldsync/sync-core';
import { sessions, withQueueClosed } from './browser';
import type { Opened } from './open-client';

/** Whether `count` unsynced changes (null: unknown) are what the user agreed to lose (`agreed`). */
function agreedTo(count: number | null, agreed: number): boolean {
  return count === null ? agreed === Infinity : count <= agreed;
}

/** What signing out needs of the app around it. */
export interface SignOutSteps {
  /** The user is asked; false keeps them signed in. */
  confirm: (question: string) => boolean;
  /** The token is removed: the app leaves the session (before the data is deleted). */
  left: () => void;
  /** Whether nobody is signed in now, asked right before the databases are deleted. */
  signedOut: () => boolean;
}

/**
 * Signs out of `session`: asks the user when changes are not synced, then removes the token and
 * deletes every FieldSync database. Resolves once done, or once the user declined.
 */
export async function signOutOf(current: Opened, session: Session, steps: SignOutSteps): Promise<void> {
  // How many unsynced changes the user agreed to lose: Infinity once they agreed without a count.
  let agreed = 0;
  for (;;) {
    // Counted as stored, not as this tab last heard: another tab may have queued a change it has not
    // been told of yet. A queue that cannot be read may hold anything. Asked without the lock: the
    // question may stay open for long, and the other tabs go on meanwhile.
    const unsynced = await current.client.unsyncedCount().catch(() => null);
    if (!agreedTo(unsynced, agreed)) {
      const question =
        unsynced === null
          ? 'FieldSync cannot tell whether changes are not synced yet; any would be lost. Sign out?'
          : `${unsynced} changes are not synced yet and will be lost. Sign out?`;
      if (!steps.confirm(question)) return;
      agreed = unsynced ?? Infinity;
    }
    // From the count to the deletion no tab queues a change: one queued since the question asks it
    // again, with the new count.
    const finished = await withQueueClosed(current.name, async () => {
      if (!agreedTo(await current.client.unsyncedCount().catch(() => null), agreed)) return false;
      // Another sign-in may have replaced this session while the user was asked.
      const stored = sessions().current();
      if (stored?.token !== session.token || stored?.id !== session.id) return true;
      // The token goes first: a page closed before the deletion finishes deletes the data on its next
      // start, since nobody is signed in then. Other tabs close the database when the deletion asks
      // them to; the lock is held until it is through, so none of them queues a change into the
      // database being deleted.
      sessions().signOut();
      current.client.dispose();
      current.storage.close();
      steps.left();
      await deleteSyncDatabases({ signedOut: steps.signedOut });
      return true;
    });
    if (finished) return;
  }
}
