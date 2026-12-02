'use client';

import type { SyncClient, SyncIndicator } from '@fieldsync/sync-core';
import {
  CircleArrowUp,
  CloudCheck,
  CloudOff,
  CloudUpload,
  HardDrive,
  KeyRound,
  LoaderCircle,
  RotateCw,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { RenewForm } from './renew-form';
import { useAppReload, useSyncState } from '../_lib/sync-context';

/** The indicator (task 3.3.3) in words, and what it means for the user's changes. */
export const INDICATOR_TEXT: Readonly<Record<SyncIndicator, { label: string; hint: string }>> = {
  synced: { label: 'synced', hint: 'Every change is on the server.' },
  connecting: {
    label: 'connecting',
    hint: 'Reaching the server. What you see is what this device last received; you can work already.',
  },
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
    label: 'not signed in: the server does not accept this token; sign in again',
    hint: 'Your changes are kept on this device and sent once you sign in again with the token you were given.',
  },
};

/**
 * Before the data of the user's sites was first loaded: what loading waits for, when it is not under
 * way (a refused sign-in or a required update stops it until the user acts; offline, or while this
 * device refuses to store data, it is tried again later). Null while it loads.
 */
export function loadingWaitsFor(indicator: SyncIndicator): string | null {
  return LOADING_WAITS_FOR[indicator];
}

const LOADING_WAITS_FOR: Readonly<Record<SyncIndicator, string | null>> = {
  offline: 'once FieldSync reaches the server',
  unauthorized: 'once the server accepts your sign-in',
  'update-required': 'once FieldSync is updated',
  error: 'once this device lets FieldSync store data',
  loading: null,
  synced: null,
  connecting: null,
  pending: null,
  rejected: null,
};

/** How each indicator looks: an icon and a colour that tell the state before the words do. */
const INDICATOR_LOOK: Readonly<Record<SyncIndicator, { icon: LucideIcon; tone: string; spin?: boolean }>> = {
  synced: { icon: CloudCheck, tone: 'bg-emerald-50 text-emerald-700 ring-emerald-600/15' },
  connecting: { icon: LoaderCircle, tone: 'bg-sky-50 text-sky-700 ring-sky-600/15', spin: true },
  pending: { icon: CloudUpload, tone: 'bg-amber-50 text-amber-800 ring-amber-600/20' },
  offline: { icon: CloudOff, tone: 'bg-zinc-100 text-zinc-700 ring-zinc-500/15' },
  rejected: { icon: TriangleAlert, tone: 'bg-rose-50 text-rose-700 ring-rose-600/15' },
  loading: { icon: LoaderCircle, tone: 'bg-sky-50 text-sky-700 ring-sky-600/15', spin: true },
  error: { icon: HardDrive, tone: 'bg-rose-50 text-rose-700 ring-rose-600/15' },
  'update-required': { icon: CircleArrowUp, tone: 'bg-indigo-50 text-indigo-700 ring-indigo-600/15' },
  unauthorized: { icon: KeyRound, tone: 'bg-rose-50 text-rose-700 ring-rose-600/15' },
};

/**
 * The status line: the indicator and how many changes wait, announced politely as it changes
 * (`role="status"`), with what it means next to it.
 */
export function StatusBar({ client }: { client: SyncClient }) {
  useSyncState(client);
  const reload = useAppReload();
  const indicator = client.indicator;
  const { label, hint } = INDICATOR_TEXT[indicator];
  const { icon: Icon, tone, spin } = INDICATOR_LOOK[indicator];
  return (
    <div className="mb-6 flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
      <div
        role="status"
        data-indicator={indicator}
        className={`inline-flex w-fit max-w-full items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium ring-1 ring-inset ${tone}`}
      >
        <Icon aria-hidden="true" className={`size-3.5 shrink-0${spin ? ' motion-safe:animate-spin' : ''}`} />
        {label} · {client.pendingCount} pending
      </div>
      <p className="text-xs leading-relaxed text-zinc-500">{hint}</p>
      {indicator === 'unauthorized' && <RenewForm />}
      {indicator === 'update-required' && (
        <button type="button" className="btn btn-primary btn-sm w-fit" onClick={reload}>
          <RotateCw aria-hidden="true" />
          Update and reload
        </button>
      )}
    </div>
  );
}
