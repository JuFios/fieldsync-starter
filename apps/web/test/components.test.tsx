import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_PART_NAME_LENGTH,
  MAX_TITLE_LENGTH,
  MemoryStorage,
  TransportError,
} from '@fieldsync/sync-core';
import { RejectionsPanel } from '../app/_components/rejections-panel';
import { StatusBar } from '../app/_components/status-bar';
import { RenewContext, type RenewOutcome } from '../app/_lib/sync-context';
import { SignInForm } from '../app/_session/screens';
import { TicketCard } from '../app/tickets/_components/ticket-card';
import { NewTicketForm, TicketList } from '../app/_components/tickets';
import { CLIENT, clientOf, FakeServer, NORTH, ticket } from './support';

const T = 'a0000000-0000-4000-8000-000000000001';

afterEach(() => jest.restoreAllMocks());

describe('the rejections panel', () => {
  it('lists two rejections of the same mutation id, one per client id, without a duplicate key', async () => {
    const server = new FakeServer();
    server.put('ticket', ticket(T, 'Pump'));
    server.answer = () => ({ code: 'NOT_FOUND', message: 'gone' });
    const client = clientOf(server);
    await client.sync();
    await client.mutate('ticket.update', { id: T, siteId: NORTH, title: 'first' });
    await client.sync();
    // The next push is refused for the client id: the client numbers its queue from 1 again.
    const push = server.push.bind(server);
    jest
      .spyOn(server, 'push')
      .mockImplementationOnce(() => Promise.reject(new TransportError(403, 'CLIENT_FORBIDDEN', 'not yours')))
      .mockImplementation(push);
    await client.mutate('ticket.update', { id: T, siteId: NORTH, title: 'second' });
    await client.sync();
    expect(client.clientId).not.toBe(CLIENT);
    expect(client.rejections.map((r) => r.mutation.id)).toEqual([1, 1]);

    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    render(<RejectionsPanel client={client} />);
    expect(screen.getAllByRole('group')).toHaveLength(2);
    expect(errors).not.toHaveBeenCalled();
  });

  it('answers a rejection with one change, which removes it, and dismisses another', async () => {
    const server = new FakeServer();
    server.put('ticket', ticket(T, 'Pump', { status: 'in_progress' }));
    server.answer = () => ({
      code: 'STATUS_CONFLICT',
      message: 'moved',
      details: { current: 'in_progress', allowed: [] },
    });
    const storage = new MemoryStorage();
    const client = clientOf(server, storage);
    await client.sync();
    await client.mutate('ticket.setStatus', { id: T, siteId: NORTH, from: 'open', to: 'cancelled' });
    await client.mutate('ticket.setStatus', { id: T, siteId: NORTH, from: 'open', to: 'in_progress' });
    await client.sync();
    expect(client.rejections).toHaveLength(2);

    // The answers are not sent: the server is out of reach.
    server.online = false;
    const user = userEvent.setup();
    render(<RejectionsPanel client={client} />);
    const [first, second] = screen.getAllByRole('group');
    if (!first || !second) throw new Error('two rejections are shown');
    await user.click(within(first).getByRole('button', { name: 'Set to done' }));
    await waitFor(() => expect(screen.getAllByRole('group')).toHaveLength(1));
    const queued = (await storage.loadQueue()).pending.map((q) => q.mutation);
    expect(queued).toMatchObject([{ name: 'ticket.setStatus', args: { from: 'in_progress', to: 'done' } }]);

    await user.click(within(second).getByRole('button', { name: 'Keep it' }));
    await waitFor(() => expect(screen.queryAllByRole('group')).toHaveLength(0));
    expect(screen.queryByRole('heading', { name: 'Changes the server refused' })).not.toBeInTheDocument();
    expect((await storage.loadQueue()).rejections).toEqual([]);
  });

  it('says so and keeps the rejection when the answer cannot be stored', async () => {
    const server = new FakeServer();
    server.answer = () => ({ code: 'INTERNAL', message: 'boom' });
    const storage = new MemoryStorage();
    const client = clientOf(server, storage);
    await client.mutate('ticket.create', { id: T, siteId: NORTH, title: 'Pump', description: '' });
    await client.sync();
    jest.spyOn(storage, 'enqueue').mockRejectedValueOnce(new Error('QuotaExceededError'));
    const user = userEvent.setup();
    render(<RejectionsPanel client={client} />);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('could not store your answer');
    expect(screen.getAllByRole('group')).toHaveLength(1);
  });

  it('says that another tab already answered a rejection, and does not offer it again', async () => {
    const server = new FakeServer();
    server.answer = () => ({ code: 'INTERNAL', message: 'boom' });
    const storage = new MemoryStorage();
    const client = clientOf(server, storage);
    await client.mutate('ticket.create', { id: T, siteId: NORTH, title: 'Pump', description: '' });
    await client.sync();
    const [rejection] = client.rejections;
    if (!rejection) throw new Error('rejected');
    // Another tab of the user dismisses it; this tab has not heard of that yet.
    await storage.commit({ rejections: { delete: [rejection.seq] } });
    const user = userEvent.setup();
    render(<RejectionsPanel client={client} />);
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('status')).toHaveTextContent('already answered in another tab');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryAllByRole('group')).toHaveLength(0);
    expect((await storage.loadQueue()).pending).toEqual([]);
    expect(client.syncError).toBeUndefined();

    await user.click(screen.getByRole('button', { name: 'OK' }));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

describe('the ticket list', () => {
  it('says that tickets are loading, or not on this device yet while offline, before the first snapshot', async () => {
    const server = new FakeServer();
    const client = clientOf(server);
    await client.ready;
    const view = render(<TicketList client={client} />);
    expect(screen.getByText('Loading tickets…')).toBeInTheDocument();
    server.online = false;
    await act(() => client.sync());
    expect(screen.getByText(/No tickets on this device yet/)).toBeInTheDocument();
    view.unmount();
  });

  it('says why tickets are not loading when the server refuses the sign-in or needs a newer app', async () => {
    for (const [status, code, why] of [
      [401, 'UNAUTHORIZED', /once the server accepts your sign-in/],
      [426, 'CLIENT_UPDATE_REQUIRED', /once FieldSync is updated/],
    ] as const) {
      const server = new FakeServer();
      jest.spyOn(server, 'snapshot').mockRejectedValue(new TransportError(status, code, 'refused'));
      jest.spyOn(server, 'pull').mockRejectedValue(new TransportError(status, code, 'refused'));
      const client = clientOf(server);
      await client.ready;
      const view = render(<TicketList client={client} />);
      await act(() => client.sync());
      expect(client.loaded).toBe(false);
      expect(screen.queryByText('Loading tickets…')).not.toBeInTheDocument();
      expect(screen.getByText(/No tickets on this device yet/)).toHaveTextContent(why);
      view.unmount();
    }
  });

  it('points to the form above only when there is one: not without a site to create tickets in', async () => {
    const server = new FakeServer();
    server.sites = [];
    const client = clientOf(server);
    render(<TicketList client={client} />);
    await act(() => client.sync());
    expect(client.profile?.sites).toEqual([]);
    expect(screen.getByText('No tickets yet.')).toBeInTheDocument();
    expect(screen.queryByText(/Create the first one above/)).not.toBeInTheDocument();
  });

  it('says that there are none yet once loaded, and lists them by title with their site and status', async () => {
    const server = new FakeServer();
    const client = clientOf(server);
    render(<TicketList client={client} />);
    await act(() => client.sync());
    expect(screen.getByText(/No tickets yet/)).toBeInTheDocument();
    server.put('ticket', ticket('a0000000-0000-4000-8000-000000000002', 'Valve', { status: 'in_progress' }));
    server.put('ticket', ticket(T, 'Boiler'));
    // The fake server keeps no change log: a new client loads the rows with a snapshot.
    const fresh = clientOf(server);
    render(<TicketList client={fresh} />);
    await act(() => fresh.sync());
    const items = within(screen.getByRole('list', { name: 'Tickets' })).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual(['Boiler — open · North', 'Valve — in progress · North']);
    expect(within(items[0] as HTMLElement).getByRole('link')).toHaveAttribute('href', `/tickets?id=${T}`);
  });
});

describe('the new ticket form', () => {
  it('waits for the sites, then creates a ticket in the site picked by name', async () => {
    const server = new FakeServer();
    const storage = new MemoryStorage();
    const client = clientOf(server, storage);
    await client.ready;
    render(<NewTicketForm client={client} />);
    expect(screen.getByText(/Your sites load once FieldSync reaches the server/)).toBeInTheDocument();
    await act(() => client.sync());
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Title'), 'Pump');
    await user.selectOptions(screen.getByLabelText('Site'), 'South');
    server.online = false;
    await user.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(async () => expect((await storage.loadQueue()).pending).toHaveLength(1));
    const [queued] = (await storage.loadQueue()).pending;
    expect(queued?.mutation).toMatchObject({
      name: 'ticket.create',
      args: { title: 'Pump', siteId: server.sites[1]?.id },
    });
    expect(screen.getByLabelText('Title')).toHaveValue('');
  });

  it('lets the title take no more than the server stores', async () => {
    const server = new FakeServer();
    const client = clientOf(server);
    await client.sync();
    render(<NewTicketForm client={client} />);
    expect(await screen.findByLabelText('Title')).toHaveAttribute('maxLength', String(MAX_TITLE_LENGTH));
  });
});

describe('the ticket card', () => {
  it('says that no ticket was chosen, that it is loading, or that it is not on this device', async () => {
    const server = new FakeServer();
    const client = clientOf(server);
    await client.ready;
    const view = render(<TicketCard client={client} id={null} />);
    expect(screen.getByText(/No ticket was chosen/)).toBeInTheDocument();
    view.rerender(<TicketCard client={client} id={T} />);
    expect(screen.getByText('Loading the ticket…')).toBeInTheDocument();
    await act(() => client.sync());
    expect(screen.getByText(/This ticket is not on this device/)).toBeInTheDocument();
  });

  it('says why the ticket is not loading while offline or when the server refuses the sign-in', async () => {
    const server = new FakeServer();
    const client = clientOf(server);
    await client.ready;
    render(<TicketCard client={client} id={T} />);
    server.online = false;
    await act(() => client.sync());
    expect(screen.queryByText('Loading the ticket…')).not.toBeInTheDocument();
    expect(screen.getByText(/This ticket is not on this device yet/)).toHaveTextContent(
      /once FieldSync reaches the server/,
    );
    server.online = true;
    jest.spyOn(server, 'snapshot').mockRejectedValue(new TransportError(401, 'UNAUTHORIZED', 'refused'));
    jest.spyOn(server, 'pull').mockRejectedValue(new TransportError(401, 'UNAUTHORIZED', 'refused'));
    await act(() => client.sync());
    expect(screen.getByText(/This ticket is not on this device yet/)).toHaveTextContent(
      /once the server accepts your sign-in/,
    );
  });

  it('bases what the user types while an edit is stored on that edit, so it does not conflict with it', async () => {
    const server = new FakeServer();
    server.put('ticket', ticket(T, 'Pump', { description: 'Leaks' }));
    const storage = new MemoryStorage();
    const client = clientOf(server, storage);
    await client.sync();
    server.online = false;
    // The first edit's write is slow: the user types on meanwhile.
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => (release = resolve));
    const enqueue = storage.enqueue.bind(storage);
    jest.spyOn(storage, 'enqueue').mockImplementationOnce(async (entry) => {
      await slow;
      return enqueue(entry);
    });
    const user = userEvent.setup();
    render(<TicketCard client={client} id={T} />);
    await user.clear(screen.getByLabelText('Title'));
    await user.type(screen.getByLabelText('Title'), 'Valve');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.type(screen.getByLabelText('Description'), ' again');
    await act(async () => {
      release();
      await slow;
    });
    await waitFor(async () => expect((await storage.loadQueue()).pending).toHaveLength(1));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(async () => expect((await storage.loadQueue()).pending).toHaveLength(2));
    const [, second] = (await storage.loadQueue()).pending;
    expect(second?.mutation.args).toEqual({
      id: T,
      siteId: NORTH,
      description: 'Leaks again',
      base: { description: 'Leaks' },
    });
  });

  it('keeps what the user typed when the title is left empty, and says why nothing was stored', async () => {
    const server = new FakeServer();
    server.put('ticket', ticket(T, 'Pump', { description: 'Leaks' }));
    const storage = new MemoryStorage();
    const client = clientOf(server, storage);
    await client.sync();
    const user = userEvent.setup();
    render(<TicketCard client={client} id={T} />);
    await user.clear(screen.getByLabelText('Description'));
    await user.type(screen.getByLabelText('Description'), 'Valve replaced');
    await user.clear(screen.getByLabelText('Title'));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    // Nothing is queued (the server would refuse it, and the form would show the stored ticket again).
    expect(screen.getByRole('alert')).toHaveTextContent('A ticket needs a title');
    expect(screen.getByLabelText('Title')).toHaveAttribute('aria-invalid', 'true');
    expect((await storage.loadQueue()).pending).toHaveLength(0);
    expect(screen.getByLabelText('Description')).toHaveValue('Valve replaced');

    await user.type(screen.getByLabelText('Title'), 'Pump room');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    // Offline: the queued edit stays in the queue to be read.
    server.online = false;
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(async () => expect((await storage.loadQueue()).pending).toHaveLength(1));
    const [queued] = (await storage.loadQueue()).pending;
    expect(queued?.mutation.args).toEqual({
      id: T,
      siteId: NORTH,
      title: 'Pump room',
      description: 'Valve replaced',
      base: { title: 'Pump', description: 'Leaks' },
    });
  });

  it('treats a title of only spaces as missing, and points it out only after a save is tried', async () => {
    const server = new FakeServer();
    server.put('ticket', ticket(T, 'Pump'));
    const storage = new MemoryStorage();
    const client = clientOf(server, storage);
    await client.sync();
    server.online = false;
    const user = userEvent.setup();
    render(<TicketCard client={client} id={T} />);
    await user.clear(screen.getByLabelText('Title'));
    await user.type(screen.getByLabelText('Title'), '   ');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent('A ticket needs a title');
    expect((await storage.loadQueue()).pending).toHaveLength(0);

    // Saved, then edited again: clearing the title is not an error until the next save.
    await user.type(screen.getByLabelText('Title'), 'Valve');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(async () => expect((await storage.loadQueue()).pending).toHaveLength(1));
    await user.clear(screen.getByLabelText('Title'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps an edit with characters the server cannot store as a draft, and says so', async () => {
    const server = new FakeServer();
    server.put('ticket', ticket(T, 'Pump'));
    const storage = new MemoryStorage();
    const client = clientOf(server, storage);
    await client.sync();
    const user = userEvent.setup();
    render(<TicketCard client={client} id={T} />);
    // A NUL character: Postgres stores none in text.
    await user.type(screen.getByLabelText('Description'), 'Valve');
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Valve\u0000 replaced' } });
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent('The description has characters that cannot be stored');
    expect(screen.getByLabelText('Description')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('Title')).toHaveAttribute('aria-invalid', 'false');
    expect((await storage.loadQueue()).pending).toHaveLength(0);
    expect(screen.getByLabelText('Description')).toHaveValue('Valve\u0000 replaced');
  });

  it('checks only the fields the user changed, and stores a title without surrounding spaces', async () => {
    const server = new FakeServer();
    // A title of only spaces, as the server accepts it (from another client).
    server.put('ticket', ticket(T, '   ', { description: 'Leaks' }));
    const storage = new MemoryStorage();
    const client = clientOf(server, storage);
    await client.sync();
    server.online = false;
    const user = userEvent.setup();
    render(<TicketCard client={client} id={T} />);
    await user.clear(screen.getByLabelText('Description'));
    await user.type(screen.getByLabelText('Description'), 'Fixed');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(async () => expect((await storage.loadQueue()).pending).toHaveLength(1));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await user.type(screen.getByLabelText('Title'), ' Valve ');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(async () => expect((await storage.loadQueue()).pending).toHaveLength(2));
    const [, second] = (await storage.loadQueue()).pending;
    expect(second?.mutation.args).toEqual({ id: T, siteId: NORTH, title: 'Valve', base: { title: '   ' } });
  });

  it('lets no text field take more than the server stores', async () => {
    const server = new FakeServer();
    server.put('ticket', ticket(T, 'Pump'));
    const client = clientOf(server);
    await client.sync();
    render(<TicketCard client={client} id={T} />);
    expect(screen.getByLabelText('Title')).toHaveAttribute('maxLength', String(MAX_TITLE_LENGTH));
    expect(screen.getByLabelText('Description')).toHaveAttribute('maxLength', String(MAX_DESCRIPTION_LENGTH));
    expect(screen.getByLabelText('Part name')).toHaveAttribute('maxLength', String(MAX_PART_NAME_LENGTH));
  });

  it('sends only the fields the user changed, based on what they saw', async () => {
    const server = new FakeServer();
    server.put('ticket', ticket(T, 'Pump', { description: 'Leaks' }));
    const storage = new MemoryStorage();
    const client = clientOf(server, storage);
    await client.sync();
    const user = userEvent.setup();
    render(<TicketCard client={client} id={T} />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Pump');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    await user.clear(screen.getByLabelText('Description'));
    await user.type(screen.getByLabelText('Description'), 'Fixed');
    server.online = false;
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(async () => expect((await storage.loadQueue()).pending).toHaveLength(1));
    const [queued] = (await storage.loadQueue()).pending;
    expect(queued?.mutation.args).toEqual({
      id: T,
      siteId: NORTH,
      description: 'Fixed',
      base: { description: 'Leaks' },
    });
  });
});

describe('signing in', () => {
  it('says that a token no request can carry is no token, instead of signing in with it', async () => {
    const signIn = jest.fn();
    render(<SignInForm onSignIn={signIn} />);
    const input = screen.getByPlaceholderText('token');
    // tech-a-token typed with the Ukrainian keyboard layout.
    await userEvent.type(input, 'еуср-ф-ещлут');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/check the keyboard layout/);
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleDescription(/check the keyboard layout/);
    expect(input).toHaveValue('еуср-ф-ещлут');
    expect(signIn).not.toHaveBeenCalled();
  });

  it('signs in with the token without surrounding spaces, and takes no empty one', async () => {
    const signIn = jest.fn();
    render(<SignInForm onSignIn={signIn} />);
    const input = screen.getByPlaceholderText('token');
    await userEvent.type(input, '   ');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(signIn).not.toHaveBeenCalled();
    await userEvent.clear(input);
    await userEvent.type(input, ' tech-a-token ');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(signIn).toHaveBeenCalledWith('tech-a-token');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('signing in again', () => {
  async function refusedClient() {
    const server = new FakeServer();
    const refusal = new TransportError(401, 'UNAUTHORIZED', 'refused');
    jest.spyOn(server, 'snapshot').mockRejectedValue(refusal);
    jest.spyOn(server, 'pull').mockRejectedValue(refusal);
    const client = clientOf(server);
    await client.ready;
    await act(() => client.sync());
    expect(client.indicator).toBe('unauthorized');
    return client;
  }

  it('is offered once the server refuses the token, and sends the new one, trimmed', async () => {
    const client = await refusedClient();
    const renew = jest.fn((_token: string) => Promise.resolve<RenewOutcome>('renewed'));
    render(
      <RenewContext.Provider value={renew}>
        <StatusBar client={client} />
      </RenewContext.Provider>,
    );
    const form = screen.getByRole('form', { name: 'Sign in again' });
    await userEvent.type(within(form).getByLabelText('New access token'), '  new-token ');
    await userEvent.click(within(form).getByRole('button', { name: 'Sign in again' }));
    await waitFor(() => expect(renew).toHaveBeenCalledWith('new-token'));
    expect(within(form).getByLabelText('New access token')).toHaveValue('');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    ['refused', /does not accept this token either/],
    ['other-user', /signs in another user/],
    ['unknown-user', /cannot tell whose data/],
    ['busy', /busy right now/],
    ['update-required', /needs an update/],
    ['failed', /could not check the token/],
    ['unreachable', /cannot be reached/],
  ] as const)(
    'says why a token that is %s does not sign the user in again, keeping what was typed',
    async (outcome, why) => {
      const client = await refusedClient();
      render(
        <RenewContext.Provider value={() => Promise.resolve(outcome)}>
          <StatusBar client={client} />
        </RenewContext.Provider>,
      );
      const input = screen.getByLabelText('New access token');
      await userEvent.type(input, 'some-token');
      await userEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(why);
      expect(input).toHaveValue('some-token');
    },
  );

  it('is not offered while the token is accepted', async () => {
    const client = clientOf(new FakeServer());
    await client.ready;
    await act(() => client.sync());
    render(<StatusBar client={client} />);
    expect(screen.queryByRole('form', { name: 'Sign in again' })).not.toBeInTheDocument();
  });
});

describe('the status line', () => {
  it('says that it is connecting until the first sync succeeds, then that it is synced', async () => {
    const client = clientOf(new FakeServer());
    render(<StatusBar client={client} />);
    expect(screen.getByRole('status')).toHaveTextContent('connecting · 0 pending');
    await act(() => client.sync());
    expect(screen.getByRole('status')).toHaveTextContent('synced · 0 pending');
  });
});
