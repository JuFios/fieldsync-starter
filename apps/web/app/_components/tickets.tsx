'use client';

import { ChevronRight, Plus } from 'lucide-react';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { MAX_TITLE_LENGTH, type Row, type SyncClient } from '@fieldsync/sync-core';
import { RejectionsPanel } from './rejections-panel';
import { StatusBadge } from './status-badge';
import { loadingWaitsFor, StatusBar } from './status-bar';
import { useSyncClient, useSyncState } from '../_lib/sync-context';
import { EmptyNote, Waiting } from './ui';

/** A new ticket: its title and the site, picked from the user's sites (names kept offline). */
export function NewTicketForm({ client }: { client: SyncClient }) {
  useSyncState(client);
  const sites = client.profile?.sites ?? [];
  const [title, setTitle] = useState('');
  const [picked, setPicked] = useState('');
  const [refused, setRefused] = useState(false);
  // The picked site, or the first one while none is picked (or the picked one is gone).
  const siteId = sites.some((s) => s.id === picked) ? picked : (sites[0]?.id ?? '');

  if (sites.length === 0) {
    return (
      <p className="card mb-6 px-5 py-4 text-sm text-zinc-500">
        {client.profile
          ? 'You have no site to create tickets in.'
          : 'Your sites load once FieldSync reaches the server; then you can create tickets, offline too.'}
      </p>
    );
  }

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const typed = title.trim();
    if (!typed) return;
    setTitle('');
    setRefused(false);
    client.mutate('ticket.create', { id: crypto.randomUUID(), siteId, title: typed, description: '' }).catch(() => {
      // Not stored (the status line says why): the title comes back unless another one was started.
      setRefused(true);
      setTitle((current) => (current === '' ? typed : current));
    });
  };

  return (
    <form onSubmit={submit} className="card mb-6 p-4 sm:p-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <label className="min-w-0 flex-1">
          <span className="field-label">Title</span>
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="New ticket title"
            required
            maxLength={MAX_TITLE_LENGTH}
            className="field"
          />
        </label>
        <label className="sm:w-48">
          <span className="field-label">Site</span>
          <select value={siteId} onChange={(e) => setPicked(e.target.value)} className="field">
            {sites.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" className="btn btn-primary">
          <Plus aria-hidden="true" />
          Create
        </button>
      </div>
      {refused && (
        <p role="alert" className="mt-3 text-sm text-rose-600">
          The ticket could not be stored on this device.
        </p>
      )}
    </form>
  );
}

function byTitle(a: Row, b: Row): number {
  return String(a.title).localeCompare(String(b.title)) || String(a.id).localeCompare(String(b.id));
}

/** The tickets of the user's sites, with the states of a list that is read from this device. */
export function TicketList({ client }: { client: SyncClient }) {
  useSyncState(client);
  const tickets = client.rows('ticket').sort(byTitle);
  const siteNames = new Map((client.profile?.sites ?? []).map((s) => [s.id, s.name]));
  if (tickets.length === 0) {
    if (!client.loaded) {
      const waitsFor = loadingWaitsFor(client.indicator);
      return (
        <div className="card px-5">
          {waitsFor ? (
            <p aria-live="polite" className="py-10 text-center text-sm text-zinc-500">
              No tickets on this device yet: they load {waitsFor}.
            </p>
          ) : (
            <Waiting>Loading tickets…</Waiting>
          )}
        </div>
      );
    }
    return (
      <div className="card">
        <EmptyNote>No tickets yet.{siteNames.size > 0 && ' Create the first one above.'}</EmptyNote>
      </div>
    );
  }
  // Each row is one link (the title; its box covers the row), so the list reads as titles. The
  // grid places the parts; the DOM keeps the order a screen reader reads: "Pump — open · North".
  return (
    <ul aria-label="Tickets" className="card divide-y divide-zinc-100 overflow-hidden">
      {tickets.map((t) => (
        <li
          key={String(t.id)}
          className="group relative grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 px-4 py-3.5 hover:bg-zinc-50/80 motion-safe:transition sm:px-5"
        >
          <Link
            href={`/tickets?id=${encodeURIComponent(String(t.id))}`}
            className="col-start-1 row-start-1 truncate text-sm font-medium text-zinc-900 after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-indigo-500"
          >
            {String(t.title)}
          </Link>
          <span className="sr-only"> — </span>
          <span className="col-start-2 row-span-2 row-start-1">
            <StatusBadge status={t.status} />
          </span>
          {siteNames.has(String(t.siteId)) && (
            <span className="col-start-1 row-start-2 mt-0.5 truncate text-xs text-zinc-500">
              <span className="sr-only"> · </span>
              {siteNames.get(String(t.siteId))}
            </span>
          )}
          <ChevronRight
            aria-hidden="true"
            className="col-start-3 row-span-2 row-start-1 size-4 text-zinc-300 group-hover:text-zinc-400 motion-safe:transition motion-safe:group-hover:translate-x-0.5"
          />
        </li>
      ))}
    </ul>
  );
}

/** The ticket list screen: what the home page shows once the user's data is open. */
export function TicketsScreen() {
  const client = useSyncClient();
  if (!client) return <Waiting>Opening the data on this device…</Waiting>;
  return (
    <>
      <h1 className="mb-3 text-2xl font-semibold tracking-tight sm:text-3xl">Tickets</h1>
      <StatusBar client={client} />
      <RejectionsPanel client={client} />
      <NewTicketForm client={client} />
      <TicketList client={client} />
    </>
  );
}
