'use client';

import { createContext, useCallback, useContext, useSyncExternalStore } from 'react';
import type { SyncClient } from '@fieldsync/sync-core';

/** The signed-in user's sync client; null until its stored state is loaded. */
export const ClientContext = createContext<SyncClient | null>(null);

export function useSyncClient(): SyncClient | null {
  return useContext(ClientContext);
}

/** Reloads into the newest version of the app (see `useAppUpdate`). */
export const ReloadContext = createContext<() => void>(() => window.location.reload());

export function useAppReload(): () => void {
  return useContext(ReloadContext);
}

/** What {@link useSyncState} needs of a client. */
export type Observable = Pick<SyncClient, 'subscribe' | 'snapshotVersion'>;

/**
 * Re-renders whenever the client's state changes, and returns its version. `subscribe` and the
 * snapshot keep their identity while the client does: React subscribes again whenever it gets a
 * different `subscribe` function (React, `useSyncExternalStore`), so a new one per render would
 * unsubscribe and subscribe on every render. The snapshot is a number, so equal states compare equal.
 */
export function useSyncState(client: Observable | null): number {
  const subscribe = useCallback(
    (onChange: () => void) => (client ? client.subscribe(onChange) : () => undefined),
    [client],
  );
  const snapshot = useCallback(() => (client ? client.snapshotVersion : 0), [client]);
  // Nothing is stored on the server's side of a static export: the first render shows no state.
  return useSyncExternalStore(subscribe, snapshot, () => 0);
}
