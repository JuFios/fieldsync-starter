'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useState } from 'react';
import {
  ALLOWED_TRANSITIONS,
  MAX_PART_QUANTITY,
  ticketEdit,
  type MutatorName,
  type Row,
  type SyncClient,
} from '@fieldsync/sync-core';
import { RejectionsPanel } from '../rejections-panel';
import { isStatus, statusWord } from '../rejections';
import { StatusBar } from '../status-bar';
import { useSyncClient, useSyncState } from '../sync-context';

const text = (value: unknown) => (typeof value === 'string' ? value : '');

/**
 * The editable fields. Until the user changes one, the form shows the stored ticket as it is now;
 * from the first change on, what they saw then is the base of their edit, so a field someone else
 * changed meanwhile is refused with both values (FIELD_CONFLICT) instead of being overwritten, and
 * only the fields the user changed are sent. The draft is kept until the edit is stored.
 */
function EditForm({ client, ticket }: { client: SyncClient; ticket: Row }) {
  const stored = { title: text(ticket.title), description: text(ticket.description) };
  const [draft, setDraft] = useState<{ base: typeof stored; typed: typeof stored } | null>(null);
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState(false);
  const shown = draft?.typed ?? stored;

  const change = (field: keyof typeof stored, value: string) =>
    setDraft((current) => {
      const start = current ?? { base: stored, typed: stored };
      return { ...start, typed: { ...start.typed, [field]: value } };
    });

  const save = () => {
    if (!draft) return;
    const args = ticketEdit({ id: text(ticket.id), siteId: text(ticket.siteId) }, draft.base, draft.typed);
    if (!args) {
      setDraft(null);
      return;
    }
    setSaving(true);
    setRefused(false);
    client
      .mutate('ticket.update', args)
      // Stored: the form shows the ticket again (with the edit applied). Typing went on meanwhile: the
      // values just stored are the base of what follows, as the user sees them now.
      .then(() => setDraft((current) => (current === draft ? null : current && { ...current, base: draft.typed })))
      // Not stored: the draft stays, to be saved again.
      .catch(() => setRefused(true))
      .finally(() => setSaving(false));
  };

  return (
    <section aria-label="Edit ticket">
      <label>
        Title
        <br />
        <input value={shown.title} onChange={(e) => change('title', e.target.value)} />
      </label>
      <br />
      <label>
        Description
        <br />
        <textarea
          value={shown.description}
          onChange={(e) => change('description', e.target.value)}
          rows={4}
          cols={50}
        />
      </label>
      <br />
      <button type="button" onClick={save} disabled={!draft || saving}>
        Save
      </button>
      {draft && (
        <button type="button" onClick={() => setDraft(null)} disabled={saving}>
          Discard changes
        </button>
      )}
      {refused && <p role="alert">The edit could not be stored on this device.</p>}
    </section>
  );
}

function Parts({ client, ticket }: { client: SyncClient; ticket: Row }) {
  const [name, setName] = useState('');
  const ticketId = text(ticket.id);
  const siteId = text(ticket.siteId);
  const parts = client.rows('part').filter((p) => p.ticketId === ticketId);
  /** A change made with a button: one that is not stored is reported by the status line. */
  const send = (mutator: MutatorName, args: Record<string, unknown>) =>
    void client.mutate(mutator, args).catch(() => undefined);

  return (
    <section aria-labelledby="parts-heading">
      <h2 id="parts-heading">Parts</h2>
      {parts.length === 0 ? (
        <p>No parts yet.</p>
      ) : (
        <ul>
          {parts.map((p) => {
            const quantity = typeof p.quantity === 'number' ? p.quantity : 0;
            const label = text(p.name);
            return (
              <li key={text(p.id)}>
                {label} × {quantity}{' '}
                <button
                  type="button"
                  aria-label={`One more ${label}`}
                  disabled={quantity >= MAX_PART_QUANTITY}
                  onClick={() => send('part.adjust', { id: p.id, siteId, delta: 1 })}
                >
                  +
                </button>
                <button
                  type="button"
                  aria-label={`One less ${label}`}
                  disabled={quantity <= 0}
                  onClick={() => send('part.adjust', { id: p.id, siteId, delta: -1 })}
                >
                  −
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const typed = name.trim();
          if (!typed) return;
          setName('');
          client
            .mutate('part.add', { id: crypto.randomUUID(), ticketId, siteId, name: typed, quantity: 1 })
            .catch(() => setName((current) => (current === '' ? typed : current)));
        }}
      >
        <label>
          Part name <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Part name" />
        </label>{' '}
        <button type="submit">Add part</button>
      </form>
    </section>
  );
}

function Status({ client, ticket }: { client: SyncClient; ticket: Row }) {
  const status = ticket.status;
  const steps = isStatus(status) ? ALLOWED_TRANSITIONS[status] : [];
  return (
    <section aria-labelledby="status-heading">
      <h2 id="status-heading">Status: {statusWord(status)}</h2>
      {steps.length === 0 ? (
        <p>No further step from here.</p>
      ) : (
        steps.map((to) => (
          <button
            key={to}
            type="button"
            onClick={() =>
              void client
                .mutate('ticket.setStatus', { id: ticket.id, siteId: ticket.siteId, from: status, to })
                .catch(() => undefined)
            }
          >
            {`Set to ${statusWord(to)}`}
          </button>
        ))
      )}
    </section>
  );
}

/** One ticket, read from this device: it opens offline, also a ticket created offline. */
export function TicketCard({ client, id }: { client: SyncClient; id: string | null }) {
  useSyncState(client);
  const back = <Link href="/">← All tickets</Link>;
  if (!id) {
    return <p>No ticket was chosen. {back}</p>;
  }
  const ticket = client.view().get(`ticket/${id}`);
  if (!ticket) {
    return (
      <>
        {back}
        <StatusBar client={client} />
        {client.loaded ? (
          <p>
            This ticket is not on this device: it was deleted, moved to a site you cannot access, or your access to its
            site was revoked.
          </p>
        ) : (
          <p aria-live="polite">Loading the ticket…</p>
        )}
        <RejectionsPanel client={client} ticketId={id} />
      </>
    );
  }
  return (
    <>
      {back}
      <h1>{text(ticket.title)}</h1>
      <StatusBar client={client} />
      <RejectionsPanel client={client} ticketId={id} />
      <EditForm key={id} client={client} ticket={ticket} />
      <Status client={client} ticket={ticket} />
      <Parts client={client} ticket={ticket} />
    </>
  );
}

/**
 * The ticket screen: the ticket named by the query (`/ticket?id=…`). Reading the query renders it in
 * the browser only; the page puts it in a Suspense boundary, as Next.js asks for `useSearchParams` in
 * a static export.
 */
export function TicketScreen() {
  const id = useSearchParams().get('id');
  const client = useSyncClient();
  if (!client) return <p aria-live="polite">Opening the data on this device…</p>;
  return <TicketCard client={client} id={id} />;
}
