'use client';

import { RejectionsPanel } from './rejections-panel';
import { StatusBar } from './status-bar';
import { useSyncClient } from './sync-context';
import { NewTicketForm, TicketList } from './tickets';

export default function HomePage() {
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
