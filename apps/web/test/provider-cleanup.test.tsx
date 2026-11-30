import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserSession } from '@fieldsync/sync-core';
import type * as SyncCore from '@fieldsync/sync-core';

/**
 * F-37: the provider releases what it starts for a session. The starter provider started a client
 * and an event stream for every token and never stopped them; after a change of token the old
 * client kept retrying and writing the old user's state. Here the browser's edges are fakes that
 * record what is opened and released (the stream belongs to the client, which `dispose()` ends); the
 * session in localStorage and the provider's effects are the real ones.
 */

interface FakeStorage {
  name: string;
  close: jest.Mock;
  /** What the provider asked to be told when the database closes under it (another tab). */
  onClosed: ((reason: 'deleted' | 'superseded' | 'terminated') => void) | undefined;
}
interface FakeClient {
  token: string;
  dispose: jest.Mock;
  sync: jest.Mock;
  unsyncedCount: jest.Mock;
}

const opened: FakeStorage[] = [];
const clients: FakeClient[] = [];
/** Resolves the next `IdbSyncStorage.open`; when null, opening completes at once. */
let holdOpen: ((release: () => void) => void) | null = null;

jest.mock('../app/_lib/use-app-update', () => ({ useAppUpdate: () => ({ update: 'current', reload: jest.fn() }) }));

jest.mock('@fieldsync/sync-core', () => {
  const actual = jest.requireActual<typeof SyncCore>('@fieldsync/sync-core');
  return {
    ...actual,
    databaseOf: (session: SyncCore.Session) => Promise.resolve(session.database ?? `db-${session.token}`),
    deleteSyncDatabases: () => Promise.resolve(true),
    HttpTransport: class {
      constructor(
        readonly api: string,
        readonly token: string,
      ) {}
    },
    BrowserTabs: class {},
    IdbSyncStorage: {
      open: (name: string, options: { onClosed?: FakeStorage['onClosed'] } = {}) =>
        new Promise<FakeStorage>((resolve) => {
          const storage: FakeStorage = { name, close: jest.fn(), onClosed: options.onClosed };
          const done = () => {
            opened.push(storage);
            resolve(storage);
          };
          if (holdOpen) holdOpen(done);
          else done();
        }),
    },
    SyncClient: class {
      readonly ready = Promise.resolve();
      readonly dispose = jest.fn();
      readonly sync = jest.fn(() => Promise.resolve());
      readonly unsyncedCount = jest.fn(() => Promise.resolve(0));
      readonly snapshotVersion = 0;
      constructor(options: { transport: { token: string } }) {
        clients.push(Object.assign(this, { token: options.transport.token }));
      }
      subscribe() {
        return () => undefined;
      }
    },
  };
});

// Imported after the mocks (jest hoists `jest.mock` above every import anyway).
import { Providers } from '../app/_session/providers';

beforeEach(() => {
  opened.length = 0;
  clients.length = 0;
  holdOpen = null;
  localStorage.clear();
});

function signedInAs(token: string): void {
  new BrowserSession(localStorage).signIn(token);
}

describe('the provider releases what it starts (F-37)', () => {
  it('disposes the client and closes its storage on unmount, and stops syncing on `online`', async () => {
    signedInAs('token-a');
    const view = render(<Providers>page</Providers>);
    await waitFor(() => expect(clients).toHaveLength(1));
    const [client] = clients as [FakeClient];
    const [storage] = opened as [FakeStorage];
    expect(client.dispose).not.toHaveBeenCalled();

    view.unmount();
    expect(client.dispose).toHaveBeenCalled();
    expect(storage.close).toHaveBeenCalled();
    client.sync.mockClear();
    window.dispatchEvent(new Event('online'));
    expect(client.sync).not.toHaveBeenCalled();
  });

  it('closes a storage whose opening finishes after the unmount, and starts no client for it', async () => {
    signedInAs('token-a');
    let release: (() => void) | undefined;
    holdOpen = (done) => {
      release = done;
    };
    const view = render(<Providers>page</Providers>);
    await waitFor(() => expect(release).toBeDefined());

    view.unmount();
    await act(async () => {
      release?.();
      // Lets the provider's open continue past the awaited storage.
      await Promise.resolve();
    });
    expect(opened).toHaveLength(1);
    expect(opened[0]?.close).toHaveBeenCalled();
    expect(clients).toHaveLength(0);
  });

  it("releases the previous user's client and storage when another user signs in", async () => {
    signedInAs('token-a');
    render(<Providers>page</Providers>);
    const signOut = await screen.findByRole('button', { name: /sign out/i });
    await waitFor(() => expect(signOut).toBeEnabled());
    const [first] = clients as [FakeClient];

    await userEvent.click(signOut);
    await userEvent.type(await screen.findByPlaceholderText('token'), 'token-b');
    await userEvent.click(screen.getByRole('button', { name: /sign in/i }));
    await waitFor(() => expect(clients).toHaveLength(2));

    expect(first.token).toBe('token-a');
    expect(first.dispose).toHaveBeenCalled();
    expect(opened[0]?.name).toBe('db-token-a');
    expect(opened[0]?.close).toHaveBeenCalled();
    const second = clients[1] as FakeClient;
    expect(second.token).toBe('token-b');
    expect(second.dispose).not.toHaveBeenCalled();
    expect(opened[1]?.close).not.toHaveBeenCalled();
  });

  it('releases the client and storage when another tab signs the user out', async () => {
    signedInAs('token-a');
    render(<Providers>page</Providers>);
    await waitFor(() => expect(clients).toHaveLength(1));
    const [client] = clients as [FakeClient];
    const [storage] = opened as [FakeStorage];

    // The other tab removed the session and deletes the database, which closes it here.
    localStorage.clear();
    act(() => storage.onClosed?.('deleted'));
    await screen.findByPlaceholderText('token');
    expect(client.dispose).toHaveBeenCalled();
    expect(storage.close).toHaveBeenCalled();
  });
});
