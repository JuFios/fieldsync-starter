'use client';

import { useSearchParams } from 'next/navigation';
import { useSyncClient } from '../sync-context';
import { TicketCard } from './ticket-card';

/**
 * One page for every ticket (`/ticket?id=…`): the export has no page per ticket, and a ticket created
 * offline has none either. Reading the query makes the page render in the browser only, inside the
 * segment's loading state (`loading.tsx`, the Suspense boundary Next.js asks for around
 * `useSearchParams` in a static export).
 */
export default function TicketPage() {
  const id = useSearchParams().get('id');
  const client = useSyncClient();
  if (!client) return <p aria-live="polite">Opening the data on this device…</p>;
  return <TicketCard client={client} id={id} />;
}
