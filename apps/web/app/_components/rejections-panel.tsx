'use client';

import { TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { RejectionAlreadyResolved, type RejectedMutation, type Row, type SyncClient } from '@fieldsync/sync-core';
import { describeRejection, type RejectionAction } from '../_lib/rejections';
import { useSyncState } from '../_lib/sync-context';

/** Whether a rejection is about the ticket `ticketId` (the change names it, or one of its parts). */
function concerns(r: RejectedMutation, ticketId: string, view: ReadonlyMap<string, Row>): boolean {
  const { args } = r.mutation;
  if (args.id === ticketId || args.ticketId === ticketId) return true;
  const part = view.get(`part/${String(args.id)}`);
  return part?.ticketId === ticketId;
}

/**
 * The changes the server refused (task 3.3.5), each with why and what can be done: an action queues
 * another change in its place, removing the rejection in the same write; dismissing removes it. Keyed
 * by the rejection's `seq`, which, unlike the mutation id, is never shared by two of them.
 */
export function RejectionsPanel({ client, ticketId }: { client: SyncClient; ticketId?: string }) {
  useSyncState(client);
  // The rejection an action is being stored for: its buttons wait, so one click queues one answer.
  const [busy, setBusy] = useState<number | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  // An answer refused because another tab of the user answered or dismissed the rejection first.
  const [answeredElsewhere, setAnsweredElsewhere] = useState(false);
  if (client.rejections.length === 0 && !answeredElsewhere) return null;
  // The rows once per render (the view copies every row and applies the queue).
  const view = client.view();
  const rejections = client.rejections.filter((r) => ticketId === undefined || concerns(r, ticketId, view));
  if (rejections.length === 0 && !answeredElsewhere) return null;
  const sites = client.profile?.sites ?? [];

  const act = (r: RejectedMutation, action: RejectionAction) => {
    setBusy(r.seq);
    setFailed(null);
    setAnsweredElsewhere(false);
    const done =
      action.kind === 'dismiss'
        ? client.dismissRejection(r.seq)
        : client.mutate(action.name, action.args, { resolves: r.seq });
    done
      .catch((err: unknown) => {
        // Nothing was queued, and the client no longer lists the rejection.
        if (err instanceof RejectionAlreadyResolved) setAnsweredElsewhere(true);
        else setFailed('This device could not store your answer; the change is still listed.');
      })
      .finally(() => setBusy(null));
  };

  return (
    <section
      aria-labelledby="rejections-heading"
      className="card mb-6 overflow-hidden border-rose-200/80 ring-4 ring-rose-500/5"
    >
      <h2
        id="rejections-heading"
        className="flex items-center gap-2 border-b border-rose-100 bg-rose-50/70 px-4 py-3 text-sm font-semibold text-rose-800 sm:px-5"
      >
        <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-rose-500" />
        Changes the server refused
      </h2>
      {answeredElsewhere && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 border-b border-rose-100 px-4 py-2.5 text-sm text-zinc-700 sm:px-5"
        >
          <p>This change was already answered in another tab; nothing more was queued.</p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setAnsweredElsewhere(false)}>
            OK
          </button>
        </div>
      )}
      {failed && (
        <p role="alert" className="border-b border-rose-100 px-4 py-2.5 text-sm text-rose-700 sm:px-5">
          {failed}
        </p>
      )}
      {rejections.length > 0 && (
        <ul className="divide-y divide-zinc-100">
          {rejections.map((r) => {
            const shown = describeRejection(r, { view, sites, newId: () => crypto.randomUUID() });
            return (
              <li key={r.seq} className="space-y-1.5 px-4 py-4 sm:px-5">
                <strong className="block text-sm font-semibold text-zinc-900">{shown.title}</strong>
                <p className="text-sm leading-relaxed text-zinc-600">{shown.explanation}</p>
                <div
                  role="group"
                  aria-label={`What to do about: ${shown.title}`}
                  className="flex flex-wrap gap-2 pt-1.5"
                >
                  {shown.actions.map((action) => (
                    <button
                      key={action.label}
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy !== null}
                      onClick={() => act(r, action)}
                    >
                      {action.label}
                    </button>
                  ))}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
