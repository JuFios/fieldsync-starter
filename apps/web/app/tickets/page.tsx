import type { Metadata } from 'next';
import { Suspense } from 'react';
import Loading from './loading';
import { TicketScreen } from './_components/ticket-card';

export const metadata: Metadata = { title: 'Ticket · FieldSync' };

/**
 * One page for every ticket (`/tickets?id=…`): the export has no page per ticket, and a ticket created
 * offline has none either. A server component; the screen reads the query and the data in the browser.
 */
export default function TicketPage() {
  return (
    <Suspense fallback={<Loading />}>
      <TicketScreen />
    </Suspense>
  );
}
