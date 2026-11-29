'use client';

import type { SyncClient, SyncIndicator } from '@fieldsync/sync-core';
import { useAppReload, useSyncState } from './sync-context';

/** The indicator (task 3.3.3) in words, and what it means for the user's changes. */
export const INDICATOR_TEXT: Readonly<Record<SyncIndicator, { label: string; hint: string }>> = {
  synced: { label: 'synced', hint: 'Every change is on the server.' },
  pending: { label: 'pending changes', hint: 'Your changes are kept on this device and sent as soon as possible.' },
  offline: {
    label: 'offline',
    hint: 'The server cannot be reached. Keep working: changes are kept on this device and sent once it can.',
  },
  rejected: { label: 'rejected changes', hint: 'The server refused some changes; see below what you can do.' },
  loading: { label: 'loading', hint: 'Reading the data of your sites from the server.' },
  error: {
    label: 'cannot save on this device',
    hint: 'This device refused to store data (it may be full): new changes may be lost on reload.',
  },
  'update-required': {
    label: 'update required: reload the app',
    hint: 'The server needs a newer FieldSync. Your changes are kept and sent after the update.',
  },
  unauthorized: {
    label: 'not signed in: the server does not accept this token; sign out and sign in again',
    hint: 'Your changes are kept on this device; signing out tells how many would be lost.',
  },
};

/**
 * The status line: the indicator and how many changes wait, announced politely as it changes
 * (`role="status"`), with what it means below it.
 */
export function StatusBar({ client }: { client: SyncClient }) {
  useSyncState(client);
  const reload = useAppReload();
  const indicator = client.indicator;
  const { label, hint } = INDICATOR_TEXT[indicator];
  return (
    <div style={{ fontSize: 13, color: '#444', margin: '8px 0 12px' }}>
      <div role="status" data-indicator={indicator}>
        {label} · {client.pendingCount} pending
      </div>
      <div>{hint}</div>
      {indicator === 'update-required' && (
        <button type="button" onClick={reload}>
          Update and reload
        </button>
      )}
    </div>
  );
}
