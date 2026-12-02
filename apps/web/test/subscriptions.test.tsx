import { act, render } from '@testing-library/react';
import { useSyncState, type Observable } from '../app/_lib/sync-context';
import HomePage from '../app/page';
import { TicketCard } from '../app/tickets/_components/ticket-card';
import { ClientContext } from '../app/_lib/sync-context';
import { clientOf, countListeners, FakeServer, ticket } from './support';

/** A store that counts its listeners and changes when the test says so. */
class CountingStore implements Observable {
  snapshotVersion = 0;
  readonly listeners = new Set<() => void>();
  subscribe = jest.fn((listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  });
  change(): void {
    this.snapshotVersion += 1;
    for (const listener of this.listeners) listener();
  }
}

function Version({ store }: { store: Observable }) {
  return <p>version {useSyncState(store)}</p>;
}

describe('subscriptions to the sync client', () => {
  it('subscribe once however often the component renders, and unsubscribe on unmount', () => {
    const store = new CountingStore();
    const view = render(<Version store={store} />);
    act(() => store.change());
    act(() => store.change());
    view.rerender(<Version store={store} />);
    expect(view.getByText('version 2')).toBeInTheDocument();
    expect(store.subscribe).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(store.listeners.size).toBe(0);
  });

  it('move to another client without leaving a listener on the previous one', () => {
    const first = new CountingStore();
    const second = new CountingStore();
    const view = render(<Version store={first} />);
    view.rerender(<Version store={second} />);
    expect(first.listeners.size).toBe(0);
    expect(second.listeners.size).toBe(1);
    view.unmount();
    expect(second.listeners.size).toBe(0);
  });

  it('leave no listener on the client once the list and the ticket card are gone', async () => {
    const server = new FakeServer();
    server.put('ticket', ticket('a0000000-0000-4000-8000-000000000001', 'Pump'));
    const client = clientOf(server);
    const listeners = countListeners(client);
    await client.sync();
    const view = render(
      <ClientContext.Provider value={client}>
        <HomePage />
        <TicketCard client={client} id="a0000000-0000-4000-8000-000000000001" />
      </ClientContext.Provider>,
    );
    expect(listeners.active).toBeGreaterThan(0);
    await act(() =>
      client.mutate('ticket.update', { id: 'a0000000-0000-4000-8000-000000000001', siteId: 'x', title: 'Valve' }),
    );
    view.unmount();
    expect(listeners.active).toBe(0);
    client.dispose();
  });
});
