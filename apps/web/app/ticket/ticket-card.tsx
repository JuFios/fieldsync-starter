'use client';

import { Minus, Package, Plus } from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useState } from 'react';
import {
  ALLOWED_TRANSITIONS,
  isStorableText,
  MAX_DESCRIPTION_LENGTH,
  MAX_PART_NAME_LENGTH,
  MAX_PART_QUANTITY,
  MAX_TITLE_LENGTH,
  ticketEdit,
  type MutatorName,
  type Row,
  type SyncClient,
} from '@fieldsync/sync-core';
import { RejectionsPanel } from '../rejections-panel';
import { isStatus, statusWord } from '../rejections';
import { StatusBadge } from '../status-badge';
import { StatusBar } from '../status-bar';
import { useSyncClient, useSyncState } from '../sync-context';
import { Waiting } from '../ui';

const text = (value: unknown) => (typeof value === 'string' ? value : '');

/** Why an edit would be refused for its values. */
type EditProblem = 'title' | 'unstorable';

function problemOf(typed: { title: string; description: string }): EditProblem | null {
  if (typed.title.trim() === '') return 'title';
  if (!isStorableText(typed.title) || !isStorableText(typed.description)) return 'unstorable';
  return null;
}

/**
 * The editable fields. Until the user changes one, the form shows the stored ticket as it is now;
 * from the first change on, what they saw then is the base of their edit, so a field someone else
 * changed meanwhile is refused with both values (FIELD_CONFLICT) instead of being overwritten, and
 * only the fields the user changed are sent. The draft is kept until the edit is stored.
 *
 * An edit the server would refuse for its values is not queued: a title that is empty (or only spaces,
 * as a new ticket's) and text with characters the server cannot store are pointed out, and the draft
 * stays. Queued, the edit would be refused and the form would show the stored ticket again, losing
 * what was typed. The fields take no more than the server stores.
 */
function EditForm({ client, ticket }: { client: SyncClient; ticket: Row }) {
  const stored = { title: text(ticket.title), description: text(ticket.description) };
  const [draft, setDraft] = useState<{ base: typeof stored; typed: typeof stored } | null>(null);
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState(false);
  // Why the last save was not queued; pointed out while it still holds, until a save is queued or
  // the draft discarded.
  const [problem, setProblem] = useState<EditProblem | null>(null);
  const shown = draft?.typed ?? stored;
  const titleMissing = problem === 'title' && problemOf(shown) === 'title';
  const unstorable = problem === 'unstorable' && problemOf(shown) === 'unstorable';

  const change = (field: keyof typeof stored, value: string) =>
    setDraft((current) => {
      const start = current ?? { base: stored, typed: stored };
      return { ...start, typed: { ...start.typed, [field]: value } };
    });

  const save = () => {
    if (!draft) return;
    const found = problemOf(draft.typed);
    setProblem(found);
    if (found) return;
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
    <section aria-label="Edit ticket" className="card p-5">
      <h2 className="mb-4 text-sm font-semibold text-zinc-900">Details</h2>
      <div className="space-y-4">
        <div>
          <label className="block">
            <span className="field-label">Title</span>
            <input
              value={shown.title}
              onChange={(e) => change('title', e.target.value)}
              maxLength={MAX_TITLE_LENGTH}
              required
              aria-invalid={titleMissing}
              aria-describedby={titleMissing ? 'title-missing' : undefined}
              className="field aria-invalid:border-rose-400 aria-invalid:focus:ring-rose-500"
            />
          </label>
          {titleMissing && (
            <p id="title-missing" role="alert" className="mt-1.5 text-sm text-rose-600">
              A ticket needs a title: nothing was saved, and what you typed is kept.
            </p>
          )}
        </div>
        <label className="block">
          <span className="field-label">Description</span>
          <textarea
            value={shown.description}
            onChange={(e) => change('description', e.target.value)}
            rows={4}
            maxLength={MAX_DESCRIPTION_LENGTH}
            className="field resize-y"
          />
        </label>
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
        {refused && (
          <p role="alert" className="mr-auto text-sm text-rose-600">
            The edit could not be stored on this device.
          </p>
        )}
        {unstorable && (
          <p role="alert" className="mr-auto text-sm text-rose-600">
            The text has characters that cannot be stored: nothing was saved, and what you typed is kept.
          </p>
        )}
        {draft && (
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              setDraft(null);
              setProblem(null);
            }}
            disabled={saving}
          >
            Discard changes
          </button>
        )}
        <button type="button" className="btn btn-primary" onClick={save} disabled={!draft || saving}>
          Save
        </button>
      </div>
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
    <section aria-labelledby="parts-heading" className="card overflow-hidden">
      <h2 id="parts-heading" className="px-5 pt-5 pb-3 text-sm font-semibold text-zinc-900">
        Parts
      </h2>
      {parts.length === 0 ? (
        <p className="px-5 pb-4 text-sm text-zinc-500">No parts yet.</p>
      ) : (
        <ul className="divide-y divide-zinc-100 border-y border-zinc-100">
          {parts.map((p) => {
            const quantity = typeof p.quantity === 'number' ? p.quantity : 0;
            const label = text(p.name);
            return (
              <li key={text(p.id)} className="flex items-center gap-3 px-5 py-2.5">
                <Package aria-hidden="true" className="size-4 shrink-0 text-zinc-400" />
                {/* The name wraps, however long, and the quantity keeps its own place next to it. */}
                <span className="min-w-0 flex-1 text-sm text-zinc-800 wrap-anywhere">{label}</span>{' '}
                <span className="shrink-0 text-sm whitespace-nowrap text-zinc-800">
                  <span className="text-zinc-400">×</span> <span className="font-medium tabular-nums">{quantity}</span>
                </span>{' '}
                <span className="flex items-center gap-1">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm btn-icon"
                    aria-label={`One more ${label}`}
                    disabled={quantity >= MAX_PART_QUANTITY}
                    onClick={() => send('part.adjust', { id: p.id, siteId, delta: 1 })}
                  >
                    <Plus aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm btn-icon"
                    aria-label={`One less ${label}`}
                    disabled={quantity <= 0}
                    onClick={() => send('part.adjust', { id: p.id, siteId, delta: -1 })}
                  >
                    <Minus aria-hidden="true" />
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      <form
        className="flex gap-2 bg-zinc-50/60 px-5 py-4"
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
        <label className="min-w-0 flex-1">
          <span className="sr-only">Part name</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Part name"
            maxLength={MAX_PART_NAME_LENGTH}
            className="field"
          />
        </label>
        <button type="submit" className="btn btn-secondary">
          <Plus aria-hidden="true" />
          Add part
        </button>
      </form>
    </section>
  );
}

function Status({ client, ticket }: { client: SyncClient; ticket: Row }) {
  const status = ticket.status;
  const steps = isStatus(status) ? ALLOWED_TRANSITIONS[status] : [];
  // The heading reads "Status: in progress": the word, then the status as a pill.
  return (
    <section aria-labelledby="status-heading" className="card p-5">
      <h2 id="status-heading" className="text-sm font-semibold text-zinc-900">
        Status: <StatusBadge status={status} />
      </h2>
      {steps.length === 0 ? (
        <p className="mt-3 text-sm text-zinc-500">No further step from here.</p>
      ) : (
        <div className="mt-4 flex flex-wrap gap-2">
          {steps.map((to) => (
            <button
              key={to}
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() =>
                void client
                  .mutate('ticket.setStatus', { id: ticket.id, siteId: ticket.siteId, from: status, to })
                  .catch(() => undefined)
              }
            >
              {`Set to ${statusWord(to)}`}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

/** One ticket, read from this device: it opens offline, also a ticket created offline. */
export function TicketCard({ client, id }: { client: SyncClient; id: string | null }) {
  useSyncState(client);
  const back = (
    <Link
      href="/"
      className="inline-flex items-center gap-1 rounded-md text-sm font-medium text-zinc-500 hover:text-zinc-900 motion-safe:transition"
    >
      ← All tickets
    </Link>
  );
  if (!id) {
    return <p className="card px-5 py-4 text-sm text-zinc-600">No ticket was chosen. {back}</p>;
  }
  const ticket = client.view().get(`ticket/${id}`);
  if (!ticket) {
    return (
      <>
        <div className="mb-5">{back}</div>
        <StatusBar client={client} />
        {client.loaded ? (
          <p className="card mb-6 px-5 py-4 text-sm leading-relaxed text-zinc-600">
            This ticket is not on this device: it was deleted, moved to a site you cannot access, or your access to its
            site was revoked.
          </p>
        ) : (
          <Waiting>Loading the ticket…</Waiting>
        )}
        <RejectionsPanel client={client} ticketId={id} />
      </>
    );
  }
  return (
    <>
      <div className="mb-5">{back}</div>
      <h1 className="mb-3 text-2xl font-semibold tracking-tight break-words sm:text-3xl">{text(ticket.title)}</h1>
      <StatusBar client={client} />
      <RejectionsPanel client={client} ticketId={id} />
      <div className="space-y-6">
        <EditForm key={id} client={client} ticket={ticket} />
        <Status client={client} ticket={ticket} />
        <Parts client={client} ticket={ticket} />
      </div>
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
  if (!client) return <Waiting>Opening the data on this device…</Waiting>;
  return <TicketCard client={client} id={id} />;
}
