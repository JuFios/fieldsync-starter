'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import type { Row, SyncClient } from '@fieldsync/sync-core';
import { RejectionsPanel } from './rejections-panel';
import { statusWord } from './rejections';
import { StatusBar } from './status-bar';
import { useSyncClient, useSyncState } from './sync-context';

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
      <p>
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
    <form onSubmit={submit} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'end' }}>
      <label>
        Title
        <br />
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="New ticket title" required />
      </label>
      <label>
        Site
        <br />
        <select value={siteId} onChange={(e) => setPicked(e.target.value)}>
          {sites.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      <button type="submit">Create</button>
      {refused && <p role="alert">The ticket could not be stored on this device.</p>}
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
      return (
        <p aria-live="polite">
          {client.indicator === 'offline'
            ? 'No tickets on this device yet: they load once FieldSync reaches the server.'
            : 'Loading tickets…'}
        </p>
      );
    }
    return <p>No tickets yet. Create the first one above.</p>;
  }
  return (
    <ul aria-label="Tickets">
      {tickets.map((t) => (
        <li key={String(t.id)}>
          <Link href={`/ticket?id=${encodeURIComponent(String(t.id))}`}>{String(t.title)}</Link> —{' '}
          {statusWord(t.status)}
          {siteNames.has(String(t.siteId)) && (
            <span style={{ color: '#666' }}> · {siteNames.get(String(t.siteId))}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

/** The ticket list screen: what the home page shows once the user's data is open. */
export function TicketsScreen() {
  const client = useSyncClient();
  if (!client) return <p aria-live="polite">Opening the data on this device…</p>;
  return (
    <>
      <h1>Tickets</h1>
      <StatusBar client={client} />
      <RejectionsPanel client={client} />
      <NewTicketForm client={client} />
      <TicketList client={client} />
    </>
  );
}
