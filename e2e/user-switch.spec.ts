import { randomUUID } from 'node:crypto';
import { TicketsPage } from './support/tickets-page';
import { expect, signIn, test } from './support/world';
import { goto, reload } from './support/navigation';

/**
 * Data of one user must not reach another user of the same browser: after the first user's
 * token is gone and a second user signs in, nothing of the first user's state is shown.
 */
test("a user who signs in after another in the same browser sees none of the other's tickets", async ({
  browser,
  world,
}) => {
  const aliceSite = await world.site('Alice');
  const bobSite = await world.site('Bob');
  const alice = await world.technician(aliceSite);
  const bob = await world.technician(bobSite);
  const secret = `Alice only ${randomUUID().slice(0, 8)}`;

  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await signIn(page, alice.token);
    await page.getByPlaceholder('New ticket title').fill(secret);
    await page.getByLabel('Site').selectOption(aliceSite);
    await page.getByRole('button', { name: 'Create' }).click();
    await expect(page.getByRole('link', { name: secret })).toBeVisible();
    await expect(page.getByText('0 pending')).toBeVisible();

    // Alice's session ends: her token is gone, as after signing out.
    await page.evaluate(() => localStorage.removeItem('fs_token'));
    await reload(page);
    await signIn(page, bob.token);

    await expect(page.getByRole('heading', { name: 'Tickets' })).toBeVisible();
    await expect(page.getByText('No tickets yet.')).toBeVisible();
    await expect(page.getByRole('link', { name: secret })).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('signing out leaves no FieldSync data in the browser, and asks first when changes are not synced', async ({
  browser,
  world,
}) => {
  const site = await world.site('Sign out');
  const tech = await world.technician(site);
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await signIn(page, tech.token);
    await expect(page.getByRole('heading', { name: 'Tickets' })).toBeVisible();
    const databases = () =>
      page.evaluate(async () =>
        (await indexedDB.databases()).map((d) => d.name).filter((n) => n?.startsWith('fieldsync')),
      );
    await expect.poll(databases).toHaveLength(1);

    // A change made offline is not synced: signing out asks, and declining keeps everything.
    // The sites to create a ticket in come with the first sync: known before going offline.
    await expect(page.getByLabel('Site')).toBeVisible();
    await context.setOffline(true);
    await page.getByPlaceholder('New ticket title').fill('Unsynced');
    await page.getByLabel('Site').selectOption(site);
    await page.getByRole('button', { name: 'Create' }).click();
    await expect(page.getByText('1 pending')).toBeVisible();
    const answers = ['dismiss', 'accept'];
    const asked: string[] = [];
    page.on('dialog', (dialog) => {
      asked.push(dialog.message());
      void (answers.shift() === 'accept' ? dialog.accept() : dialog.dismiss());
    });
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('link', { name: 'Unsynced' })).toBeVisible();
    await expect.poll(databases).toHaveLength(1);

    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
    expect(asked).toEqual([
      '1 changes are not synced yet and will be lost. Sign out?',
      '1 changes are not synced yet and will be lost. Sign out?',
    ]);
    await expect.poll(databases).toEqual([]);
    expect(await page.evaluate(() => localStorage.getItem('fs_token'))).toBeNull();
  } finally {
    await context.close();
  }
});

test('signing out counts the changes another tab stored before this tab was told of them', async ({
  browser,
  world,
}) => {
  const site = await world.site('Sign out, two tabs');
  const tech = await world.technician(site);
  const context = await browser.newContext();
  try {
    const here = await context.newPage();
    await signIn(here, tech.token);
    await expect(here.getByRole('heading', { name: 'Tickets' })).toBeVisible();

    // The other tab's messages to this one are lost, as when the change is signed out before they
    // arrive: only what is stored tells this tab about it.
    const other = await context.newPage();
    await other.addInitScript(() => {
      BroadcastChannel.prototype.postMessage = () => undefined;
    });
    await goto(other, '/');
    // The sites to create a ticket in come with the first sync: known before going offline.
    await expect(other.getByLabel('Site')).toBeVisible();
    await context.setOffline(true);
    await other.getByPlaceholder('New ticket title').fill('Made in the other tab');
    await other.getByLabel('Site').selectOption(site);
    await other.getByRole('button', { name: 'Create' }).click();
    await expect(other.getByText('1 pending')).toBeVisible();
    await expect(here.getByText('0 pending')).toBeVisible();

    const asked: string[] = [];
    here.on('dialog', (dialog) => {
      asked.push(dialog.message());
      void dialog.dismiss();
    });
    await here.getByRole('button', { name: 'Sign out' }).click();
    await expect.poll(() => asked).toEqual(['1 changes are not synced yet and will be lost. Sign out?']);
    // Declined: still signed in, and the change is still stored.
    await expect(here.getByRole('heading', { name: 'Tickets' })).toBeVisible();
    await expect(other.getByRole('link', { name: 'Made in the other tab' })).toBeVisible();
  } finally {
    await context.close();
  }
});

test('signing out asks again when another tab queued a change while the question was open', async ({
  browser,
  world,
}) => {
  const site = await world.site('Sign out, a change meanwhile');
  const tech = await world.technician(site);
  const context = await browser.newContext();
  try {
    const here = await context.newPage();
    await signIn(here, tech.token);
    const other = await context.newPage();
    await goto(other, '/');
    await expect(other.getByRole('heading', { name: 'Tickets' })).toBeVisible();
    // The sites to create a ticket in come with the first sync: known before going offline.
    await expect(other.getByLabel('Site')).toBeVisible();
    await context.setOffline(true);
    const create = async (title: string) => {
      await other.getByPlaceholder('New ticket title').fill(title);
      await other.getByLabel('Site').selectOption(site);
      await other.getByRole('button', { name: 'Create' }).click();
      await expect(other.getByRole('link', { name: title })).toBeVisible();
    };
    await create('First offline change');

    const asked: string[] = [];
    here.on('dialog', (dialog) => {
      asked.push(dialog.message());
      // While the first question is open, the other tab queues one more change; the user agrees to
      // lose the one they were told of, not the new one.
      void (async () => {
        if (asked.length === 1) {
          await create('Made while asked');
          await dialog.accept();
        } else {
          await dialog.dismiss();
        }
      })();
    });
    await here.getByRole('button', { name: 'Sign out' }).click();
    await expect
      .poll(() => asked)
      .toEqual([
        '1 changes are not synced yet and will be lost. Sign out?',
        '2 changes are not synced yet and will be lost. Sign out?',
      ]);
    // Declined the second time: still signed in, and both changes are kept.
    await expect(here.getByRole('button', { name: 'Sign out' })).toBeEnabled();
    await expect(here.getByRole('link', { name: 'Made while asked' })).toBeVisible();
    await expect(here.getByRole('link', { name: 'First offline change' })).toBeVisible();
    await expect(here.getByText('2 pending')).toBeVisible();
  } finally {
    await context.close();
  }
});

test('a tab showing the sign-in form takes up a session signed in in another tab: one per browser', async ({
  browser,
  world,
}) => {
  const aliceSite = await world.site('Alice, one session');
  const alice = await world.technician(aliceSite);
  const context = await browser.newContext();
  try {
    // Both tabs were open on the sign-in form before anyone signed in.
    const first = await context.newPage();
    const second = await context.newPage();
    await goto(first, '/');
    await goto(second, '/');
    await expect(second.getByRole('button', { name: 'Sign in' })).toBeVisible();

    await first.getByPlaceholder('token').fill(alice.token);
    await first.getByRole('button', { name: 'Sign in' }).click();
    await expect(first.getByRole('heading', { name: 'Tickets' })).toBeVisible();
    // The second tab now shows Alice's session: nobody else can sign in alongside her, so no sign-out
    // of another user can delete her offline work.
    await expect(second.getByRole('heading', { name: 'Tickets' })).toBeVisible();
    await expect(second.getByRole('button', { name: 'Sign in' })).toHaveCount(0);

    // The sites to create a ticket in come with the first sync: known before going offline.
    await expect(first.getByLabel('Site')).toBeVisible();
    await context.setOffline(true);
    await first.getByPlaceholder('New ticket title').fill('Alice offline');
    await first.getByLabel('Site').selectOption(aliceSite);
    await first.getByRole('button', { name: 'Create' }).click();
    await expect(first.getByText('1 pending')).toBeVisible();
    // Signing out in the second tab is signing Alice out: it asks about her change.
    const asked: string[] = [];
    second.on('dialog', (dialog) => {
      asked.push(dialog.message());
      void dialog.dismiss();
    });
    await second.getByRole('button', { name: 'Sign out' }).click();
    await expect.poll(() => asked).toEqual(['1 changes are not synced yet and will be lost. Sign out?']);
    await expect(first.getByRole('link', { name: 'Alice offline' })).toBeVisible();
  } finally {
    await context.close();
  }
});

test('a sign-in sent while another tab holds a session takes that session up instead of replacing it', async ({
  browser,
  world,
}) => {
  const aliceSite = await world.site('Alice, sign-in race');
  const alice = await world.technician(aliceSite);
  const bob = await world.technician(await world.site('Bob, sign-in race'));
  const context = await browser.newContext();
  try {
    const first = await context.newPage();
    const second = await context.newPage();
    // The second tab does not hear of the first tab's sign-in in time (its storage event is lost).
    await second.addInitScript(() => {
      const add = window.addEventListener.bind(window);
      window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: unknown) => {
        if (type !== 'storage') add(type, listener, options as AddEventListenerOptions | undefined);
      }) as typeof window.addEventListener;
    });
    await goto(second, '/');
    await signIn(first, alice.token);
    await expect(first.getByRole('heading', { name: 'Tickets' })).toBeVisible();
    await expect(second.getByRole('button', { name: 'Sign in' })).toBeVisible();

    await second.getByPlaceholder('token').fill(bob.token);
    await second.getByRole('button', { name: 'Sign in' }).click();
    // Alice's session, not Bob's: Bob signing out later would delete Alice's work.
    await expect(second.getByRole('heading', { name: 'Tickets' })).toBeVisible();
    await expect(second.getByLabel('Site')).toContainText('Alice, sign-in race');
    expect(await second.evaluate(() => localStorage.getItem('fs_token'))).toBe(alice.token);
  } finally {
    await context.close();
  }
});

for (const who of ['another user', 'the same user'] as const) {
  test(`a tab that learns of a sign-out late keeps the session ${who} started since`, async ({ browser, world }) => {
    const site = await world.site(`Late sign-out, ${who}`);
    const first = await world.technician(site);
    const second = who === 'the same user' ? first : await world.technician(site);
    const context = await browser.newContext();
    try {
      const here = await context.newPage();
      await signIn(here, first.token);
      await expect(here.getByRole('heading', { name: 'Tickets' })).toBeVisible();
      const late = await context.newPage();
      await goto(late, '/');
      await expect(late.getByRole('heading', { name: 'Tickets' })).toBeVisible();

      // The change below must stay only in the queue. The same user goes offline (set now: the
      // browser applies it to the other tab too, which waits for it while busy). Another user signs in
      // online, to learn their sites, and their pushes fail instead (the route is set up now too).
      let pushesFail = false;
      await context.route('**/sync/push', (route) => (pushesFail ? route.abort() : route.continue()));
      if (who === 'the same user') await context.setOffline(true);
      // The other tab cannot run for a while (a suspended background tab, or one busy with a long
      // task): it learns of the sign-out only after the user signed in again here.
      const busyFor = 6_000;
      // Taken before the tab starts its task, so it ends no sooner than this.
      const busyUntil = Date.now() + busyFor;
      const busy = late.evaluate((ms) => {
        const until = Date.now() + ms;
        while (Date.now() < until);
      }, busyFor);
      await here.getByRole('button', { name: 'Sign out' }).click();
      // Signed in again on the form the sign-out shows.
      await here.getByPlaceholder('token').fill(second.token);
      await here.getByRole('button', { name: 'Sign in' }).click();
      if (who === 'another user') {
        // Another user's database opens at once; the same user's waits for the deletion.
        await expect(here.getByLabel('Site')).toBeVisible();
        pushesFail = true;
        await here.getByPlaceholder('New ticket title').fill('Made after signing in again');
        await here.getByLabel('Site').selectOption(site);
        await here.getByRole('button', { name: 'Create' }).click();
        await expect(here.getByText('1 pending')).toBeVisible();
      }
      // Otherwise the other tab learned of the sign-out in time, and this test proves nothing.
      expect(Date.now(), 'signed in again while the other tab was still busy').toBeLessThan(busyUntil);
      await busy;

      // The late tab takes up the session signed in now instead of deleting it.
      await expect(late.getByRole('heading', { name: 'Tickets' })).toBeVisible();
      await expect(late.getByRole('button', { name: 'Sign in' })).toHaveCount(0);
      await expect(here.getByRole('heading', { name: 'Tickets' })).toBeVisible();
      await expect(here.getByRole('button', { name: 'Sign in' })).toHaveCount(0);
      if (who === 'another user') {
        await expect(late.getByRole('link', { name: 'Made after signing in again' })).toBeVisible();
        await expect(here.getByText('1 pending')).toBeVisible();
      }
      const databases = await here.evaluate(async () =>
        (await indexedDB.databases()).map((d) => d.name).filter((n) => n?.startsWith('fieldsync')),
      );
      expect(databases).toHaveLength(1);
    } finally {
      await context.close();
    }
  });
}

test('a tab that still reads the old token when it learns of a sign-out signs out too', async ({ browser, world }) => {
  const site = await world.site('Stale sign-out');
  const tech = await world.technician(site);
  const context = await browser.newContext();
  try {
    const here = await context.newPage();
    await signIn(here, tech.token);
    await expect(here.getByRole('heading', { name: 'Tickets' })).toBeVisible();

    // Another tab's localStorage is updated asynchronously: in this tab it lags behind by two
    // seconds, so the deletion reaches it while it still reads the token of the session signed out.
    const lagging = await context.newPage();
    await lagging.addInitScript(() => {
      const seen = new Map<string, string | null>();
      // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its storage below
      const getItem = Storage.prototype.getItem;
      Storage.prototype.getItem = function (this: Storage, key: string) {
        return seen.has(key) ? (seen.get(key) ?? null) : getItem.call(this, key);
      };
      addEventListener('storage', (event) => {
        if (event.key === null) return;
        const key = event.key;
        if (!seen.has(key)) seen.set(key, event.oldValue);
        setTimeout(() => seen.delete(key), 2_000);
      });
    });
    await goto(lagging, '/');
    await expect(lagging.getByRole('heading', { name: 'Tickets' })).toBeVisible();

    await here.getByRole('button', { name: 'Sign out' }).click();
    await expect(here.getByRole('button', { name: 'Sign in' })).toBeVisible();
    await expect(lagging.getByRole('button', { name: 'Sign in' })).toBeVisible();
    // Nothing of the signed-out user stays: no tab opened their database again.
    await here.waitForTimeout(2_500);
    await expect(lagging.getByRole('button', { name: 'Sign in' })).toBeVisible();
    const databases = await here.evaluate(async () =>
      (await indexedDB.databases()).map((d) => d.name).filter((n) => n?.startsWith('fieldsync')),
    );
    expect(databases).toEqual([]);
  } finally {
    await context.close();
  }
});

test('a tab that opens the database only after another tab signed out keeps nothing of the user', async ({
  browser,
  world,
}) => {
  const site = await world.site('Opened after sign-out');
  const tech = await world.technician(site);
  const context = await browser.newContext();
  try {
    const here = await context.newPage();
    await signIn(here, tech.token);
    await new TicketsPage(here).create('Signed-out user ticket', site);
    await expect(here.getByText('synced · 0 pending')).toBeVisible();

    // The other tab reads the session as it starts, but names its database (a SHA-256 of the
    // token) and so opens it only once let through: a tab busy between the two, which another
    // tab's sign-out overtakes.
    const late = await context.newPage();
    await late.addInitScript(() => {
      const subtle = crypto.subtle;
      const digest = subtle.digest.bind(subtle);
      const gate = new Promise<void>((resolve) => {
        Object.assign(window, { letOpen: resolve });
      });
      Object.defineProperty(subtle, 'digest', {
        value: async (...args: Parameters<SubtleCrypto['digest']>) => {
          await gate;
          return digest(...args);
        },
      });
    });
    await goto(late, '/');
    await expect(late.getByText('Opening the data on this device')).toBeVisible();

    await here.getByRole('button', { name: 'Sign out' }).click();
    await expect(here.getByRole('button', { name: 'Sign in' })).toBeVisible();
    const databases = () =>
      here.evaluate(async () =>
        (await indexedDB.databases()).map((d) => d.name).filter((n) => n?.startsWith('fieldsync')),
      );
    await expect.poll(databases).toEqual([]);

    // Opened now, the database is created anew: the tab leaves the session instead of filling it.
    await late.evaluate(() => (window as unknown as { letOpen: () => void }).letOpen());
    await expect(late.getByRole('button', { name: 'Sign in' })).toBeVisible();
    await expect(late.getByRole('link', { name: 'Signed-out user ticket' })).toHaveCount(0);
    await expect.poll(databases).toEqual([]);
  } finally {
    await context.close();
  }
});

test('says the token is not accepted, instead of offline, and keeps a change made meanwhile', async ({
  browser,
  world,
  db,
}) => {
  const site = await world.site('Replaced token');
  const tech = await world.technician(site);
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const app = new TicketsPage(page);
    await app.signIn(tech.token);
    await app.expectSynced();
    // An administrator replaces the token while the page is open.
    await db.query(`UPDATE users SET token_hash = sha256(convert_to(gen_random_uuid()::text, 'UTF8')) WHERE id = $1`, [
      tech.id,
    ]);
    await app.create('Typed anyway', site);
    const status = page.getByRole('status');
    await expect(status).toContainText('not signed in: the server does not accept this token');
    await expect(status).toContainText('1 pending');

    // Signing in again keeps the change: a token of another user is refused, the user's new one
    // sends it, in this tab and in another one of the same session.
    const second = new TicketsPage(await context.newPage());
    await second.open();
    await expect(second.status).toContainText('not signed in');
    const someoneElse = await world.technician(site);
    const form = page.getByRole('form', { name: 'Sign in again' });
    await form.getByLabel('New access token').fill(someoneElse.token);
    await form.getByRole('button', { name: 'Sign in again' }).click();
    await expect(form.getByRole('alert')).toContainText('This token signs in another user');
    await expect(status).toContainText('1 pending');

    const renewed = `renewed-${tech.id}`;
    await db.query(`UPDATE users SET token_hash = sha256(convert_to($2, 'UTF8')) WHERE id = $1`, [tech.id, renewed]);
    await form.getByLabel('New access token').fill(renewed);
    await form.getByRole('button', { name: 'Sign in again' }).click();
    await app.expectSynced();
    await expect(app.ticket('Typed anyway')).toBeVisible();
    await second.expectSynced();
    await expect(second.ticket('Typed anyway')).toBeVisible();
    const { rows } = await db.query(`SELECT 1 FROM entities WHERE data->>'title' = 'Typed anyway' AND site_id = $1`, [
      site,
    ]);
    expect(rows).toHaveLength(1);
  } finally {
    await context.close();
  }
});
