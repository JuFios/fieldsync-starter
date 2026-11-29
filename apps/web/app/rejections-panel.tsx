'use client';

import { useState } from 'react';
import type { RejectedMutation, Row, SyncClient } from '@fieldsync/sync-core';
import { describeRejection, type RejectionAction } from './rejections';
import { useSyncState } from './sync-context';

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
  if (client.rejections.length === 0) return null;
  // The rows once per render (the view copies every row and applies the queue).
  const view = client.view();
  const rejections = client.rejections.filter((r) => ticketId === undefined || concerns(r, ticketId, view));
  if (rejections.length === 0) return null;
  const sites = client.profile?.sites ?? [];

  const act = (r: RejectedMutation, action: RejectionAction) => {
    setBusy(r.seq);
    setFailed(null);
    const done =
      action.kind === 'dismiss'
        ? client.dismissRejection(r.seq)
        : client.mutate(action.name, action.args, { resolves: r.seq });
    done
      .catch(() => setFailed('This device could not store your answer; the change is still listed.'))
      .finally(() => setBusy(null));
  };

  return (
    <section
      aria-labelledby="rejections-heading"
      style={{ border: '1px solid #e0b4b4', padding: 12, margin: '12px 0' }}
    >
      <h2 id="rejections-heading" style={{ fontSize: 16, marginTop: 0 }}>
        Changes the server refused
      </h2>
      {failed && <p role="alert">{failed}</p>}
      <ul style={{ paddingLeft: 16 }}>
        {rejections.map((r) => {
          const shown = describeRejection(r, { view, sites, newId: () => crypto.randomUUID() });
          return (
            <li key={r.seq} style={{ marginBottom: 8 }}>
              <strong>{shown.title}</strong>
              <p style={{ margin: '4px 0' }}>{shown.explanation}</p>
              <div role="group" aria-label={`What to do about: ${shown.title}`} style={{ display: 'flex', gap: 8 }}>
                {shown.actions.map((action) => (
                  <button key={action.label} type="button" disabled={busy !== null} onClick={() => act(r, action)}>
                    {action.label}
                  </button>
                ))}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
