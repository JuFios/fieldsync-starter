import { randomUUID } from 'node:crypto';
import { expect, signIn, test } from './support/world';

/**
 * Data of one user must not reach another user of the same browser (F-40): after the first user's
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
    await page.locator('form input').nth(1).fill(aliceSite);
    await page.getByRole('button', { name: 'Create' }).click();
    await expect(page.getByRole('link', { name: secret })).toBeVisible();
    await expect(page.getByText('0 pending')).toBeVisible();

    // Alice's session ends: her token is gone, as after signing out.
    await page.evaluate(() => localStorage.removeItem('fs_token'));
    await page.reload();
    await signIn(page, bob.token);

    await expect(page.getByRole('heading', { name: 'Tickets' })).toBeVisible();
    // Alice's ticket, not "no tickets": until the server filters incremental pulls by the user's sites
    // (known defect F-07), tickets that parallel tests create on other sites can reach Bob's list.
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
    await context.setOffline(true);
    await page.getByPlaceholder('New ticket title').fill('Unsynced');
    await page.locator('form input').nth(1).fill(site);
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
    await other.goto('/');
    await context.setOffline(true);
    await other.getByPlaceholder('New ticket title').fill('Made in the other tab');
    await other.locator('form input').nth(1).fill(site);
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
      await late.goto('/');
      await expect(late.getByRole('heading', { name: 'Tickets' })).toBeVisible();

      // Offline, so the change below stays only in the queue (set now: the browser applies it to the
      // other tab too, which waits for it while busy).
      await context.setOffline(true);
      // The other tab cannot run for a while (a suspended background tab, or one busy with a long
      // task): it learns of the sign-out only after the user signed in again here.
      const busy = late.evaluate(() => {
        const until = Date.now() + 6_000;
        while (Date.now() < until);
      });
      await here.getByRole('button', { name: 'Sign out' }).click();
      // Signed in again on the form the sign-out shows (offline, the page cannot be reloaded).
      await here.getByPlaceholder('token').fill(second.token);
      await here.getByRole('button', { name: 'Sign in' }).click();
      if (who === 'another user') {
        // Another user's database opens at once; the same user's waits for the deletion.
        await here.getByPlaceholder('New ticket title').fill('Made after signing in again');
        await here.locator('form input').nth(1).fill(site);
        await here.getByRole('button', { name: 'Create' }).click();
        await expect(here.getByText('1 pending')).toBeVisible();
      }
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
