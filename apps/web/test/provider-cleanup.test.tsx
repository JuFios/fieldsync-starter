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
/** The databases deleted one by one (`IdbSyncStorage.delete`), and the deletions of all of them. */
const deletedOne: string[] = [];
let deletedAll = 0;
/** Resolves the next `IdbSyncStorage.open`; when null, opening completes at once. */
let holdOpen: ((release: () => void) => void) | null = null;

jest.mock('../app/_lib/use-app-update', () => ({ useAppUpdate: () => ({ update: 'current', reload: jest.fn() }) }));

jest.mock('@fieldsync/sync-core', () => {
  const actual = jest.requireActual<typeof SyncCore>('@fieldsync/sync-core');
  return {
    ...actual,
    databaseOf: (session: SyncCore.Session) => Promise.resolve(session.database ?? `db-${session.token}`),
    deleteSyncDatabases: (options: { signedOut?: () => boolean } = {}) => {
      if (options.signedOut && !options.signedOut()) return Promise.resolve(false);
      deletedAll += 1;
      return Promise.resolve(true);
    },
    HttpTransport: class {
      constructor(
        readonly api: string,
        readonly token: string,
      ) {}
    },
    BrowserTabs: class {},
    IdbSyncStorage: {
      delete: (name: string) => {
        deletedOne.push(name);
        return Promise.resolve();
      },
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
  deletedOne.length = 0;
  deletedAll = 0;
  holdOpen = null;
  localStorage.clear();
});

function signedInAs(token: string): void {
  new BrowserSession(localStorage).signIn(token);
}

/** What another tab's write to `localStorage` tells this one (jsdom sends none for its own writes). */
function storageChanged(): void {
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }));
  });
}

/** Opening the database waits until the returned function is called. */
function holdTheOpen(): { release: () => Promise<void>; held: () => boolean } {
  let done: (() => void) | undefined;
  holdOpen = (finish) => {
    done = finish;
  };
  return {
    held: () => done !== undefined,
    release: () =>
      act(async () => {
        done?.();
        // Lets the provider's open continue past the awaited storage and session checks.
        for (let i = 0; i < 5; i += 1) await Promise.resolve();
      }),
  };
}

describe('the provider releases what it starts (F-37)', () => {
  it('disposes the client and closes its storage on unmount, and stops syncing on `online` and `offline`', async () => {
    signedInAs('token-a');
    const view = render(<Providers>page</Providers>);
    await waitFor(() => expect(clients).toHaveLength(1));
    const [client] = clients as [FakeClient];
    const [storage] = opened as [FakeStorage];
    expect(client.dispose).not.toHaveBeenCalled();
    // Back online there is something to fetch; offline, the failed sync says so at once.
    client.sync.mockClear();
    window.dispatchEvent(new Event('offline'));
    window.dispatchEvent(new Event('online'));
    expect(client.sync).toHaveBeenCalledTimes(2);

    view.unmount();
    expect(client.dispose).toHaveBeenCalled();
    expect(storage.close).toHaveBeenCalled();
    client.sync.mockClear();
    window.dispatchEvent(new Event('offline'));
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

describe('the tab follows the session stored in the browser', () => {
  // A local database name as the app makes them (a renewal keeps the one of its session).
  const DATABASE = `fieldsync-${'a'.repeat(64)}`;

  it('starts no client for a database opened after another tab signed out, and deletes it', async () => {
    signedInAs('token-a');
    const open = holdTheOpen();
    render(<Providers>page</Providers>);
    await waitFor(() => expect(open.held()).toBe(true));

    // Another tab signed out and deleted the database; opening it now creates it anew.
    localStorage.clear();
    await open.release();

    await screen.findByPlaceholderText('token');
    expect(clients).toHaveLength(0);
    expect(opened[0]?.close).toHaveBeenCalled();
    expect(deletedOne).toContain('db-token-a');
    await waitFor(() => expect(deletedAll).toBe(1));
  });

  it('deletes the database it opens after leaving the session, which its deletion could not list', async () => {
    signedInAs('token-a');
    const open = holdTheOpen();
    render(<Providers>page</Providers>);
    await waitFor(() => expect(open.held()).toBe(true));

    // Told of the sign-out while its open waits: it leaves, and deletes what exists by then.
    localStorage.clear();
    storageChanged();
    await screen.findByPlaceholderText('token');
    await waitFor(() => expect(deletedAll).toBe(1));
    expect(deletedOne).toEqual([]);

    // The open goes through afterwards, creating the database anew.
    await open.release();
    expect(clients).toHaveLength(0);
    expect(opened[0]?.close).toHaveBeenCalled();
    expect(deletedOne).toEqual(['db-token-a']);
  });

  it('takes up the session of another user signed in since, and deletes the database it opened late', async () => {
    signedInAs('token-a');
    const open = holdTheOpen();
    render(<Providers>page</Providers>);
    await waitFor(() => expect(open.held()).toBe(true));

    localStorage.clear();
    signedInAs('token-b');
    holdOpen = null;
    await open.release();

    await waitFor(() => expect(clients).toHaveLength(1));
    expect(clients[0]?.token).toBe('token-b');
    expect(opened.map((s) => s.name)).toEqual(['db-token-a', 'db-token-b']);
    expect(opened[0]?.close).toHaveBeenCalled();
    expect(new Set(deletedOne)).toEqual(new Set(['db-token-a']));
    expect(deletedAll).toBe(0);
  });

  it('leaves the session as soon as another tab removes it, before the deletion closes the database', async () => {
    signedInAs('token-a');
    render(<Providers>page</Providers>);
    await waitFor(() => expect(clients).toHaveLength(1));
    const [client] = clients as [FakeClient];

    localStorage.clear();
    storageChanged();

    await screen.findByPlaceholderText('token');
    expect(client.dispose).toHaveBeenCalled();
    expect(opened[0]?.close).toHaveBeenCalled();
    await waitFor(() => expect(deletedAll).toBe(1));
  });

  it('goes on with a renewal of its database, also when a read falls between its writes', async () => {
    signedInAs('token-a');
    new BrowserSession(localStorage).renew('token-a1', DATABASE);
    render(<Providers>page</Providers>);
    await waitFor(() => expect(clients).toHaveLength(1));

    // The renewal's first write (a new sign-in id) is read before its token: nothing changes yet.
    localStorage.setItem('fs_session', '00000000-0000-4000-8000-000000000001');
    storageChanged();
    new BrowserSession(localStorage).renew('token-a2', DATABASE);
    storageChanged();

    await waitFor(() => expect(clients).toHaveLength(2));
    expect(clients.map((c) => c.token)).toEqual(['token-a1', 'token-a2']);
    expect(opened.map((s) => s.name)).toEqual([DATABASE, DATABASE]);
    expect(screen.queryByPlaceholderText('token')).toBeNull();
    expect(deletedAll + deletedOne.length).toBe(0);
  });
});

describe('what the tab says when the browser keeps no data for it', () => {
  it('offers a reload when the browser closes the open database under it', async () => {
    signedInAs('token-a');
    render(<Providers>page</Providers>);
    await waitFor(() => expect(clients).toHaveLength(1));
    const [client] = clients as [FakeClient];

    act(() => opened[0]?.onClosed?.('terminated'));

    expect(await screen.findByRole('alert')).toHaveTextContent(/browser closed the data FieldSync keeps/);
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
    expect(client.dispose).toHaveBeenCalled();
  });

  it('says that it cannot keep data when reading localStorage throws, as where site data is blocked', async () => {
    jest.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Access is denied for this document.', 'SecurityError');
    });
    try {
      render(<Providers>page</Providers>);
      expect(await screen.findByRole('alert')).toHaveTextContent(/does not let FieldSync keep data/);
      expect(screen.queryByRole('button', { name: 'Reload' })).not.toBeInTheDocument();
      expect(opened).toHaveLength(0);
    } finally {
      jest.restoreAllMocks();
    }
  });
});
