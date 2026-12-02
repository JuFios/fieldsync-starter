import { randomUUID } from 'node:crypto';
import type { BrowserContext, Page } from '@playwright/test';
import { TicketsPage } from './support/tickets-page';
import { expect, test } from './support/world';
import { goto, reload } from './support/navigation';

const unique = (title: string) => `${title} ${randomUUID().slice(0, 8)}`;

/** Resolves once the app's service worker is active: the app shell is in its cache. */
async function shellCached(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
}

async function signedIn(context: BrowserContext, token: string): Promise<TicketsPage> {
  const app = new TicketsPage(await context.newPage());
  await app.signIn(token);
  await app.expectSynced();
  return app;
}

test.describe('the app offline (task 3.3.9)', () => {
  test('opens the list and the card from a cold start offline, also of a ticket created offline', async ({
    browser,
    world,
  }) => {
    const site = await world.site('Cold start');
    const tech = await world.technician(site);
    const context = await browser.newContext();
    try {
      const app = await signedIn(context, tech.token);
      const online = unique('Made online');
      await app.create(online, site);
      await app.expectSynced();
      await shellCached(app.page);
      await app.page.close();

      // A new page while the device is offline: nothing comes from the network.
      await context.setOffline(true);
      const cold = new TicketsPage(await context.newPage());
      await cold.open();
      await expect(cold.ticket(online)).toBeVisible();
      const offline = unique('Made offline');
      await cold.create(offline, site);
      await expect(cold.status).toHaveText('offline · 1 pending');

      // Its card, by a link and by its address after a reload.
      await cold.ticket(offline).click();
      await expect(cold.page.getByRole('heading', { level: 1, name: offline })).toBeVisible();
      await reload(cold.page);
      await expect(cold.page.getByRole('heading', { level: 1, name: offline })).toBeVisible();
      await expect(cold.status).toHaveText('offline · 1 pending');
      await cold.page.getByRole('link', { name: '← All tickets' }).click();
      await expect(cold.ticket(online)).toBeVisible();

      // Back online, the change made offline reaches the server.
      await context.setOffline(false);
      await cold.expectSynced();
    } finally {
      await context.close();
    }
  });

  test("redirects a link of the original app's ticket page", async ({ browser, world }) => {
    const site = await world.site('Old links online');
    const tech = await world.technician(site);
    const context = await browser.newContext();
    try {
      const app = await signedIn(context, tech.token);
      const title = unique('Linked');
      await app.create(title, site);
      await app.expectSynced();
      const id = await app.idOf(title);

      // A new browser, so no service worker: the server answers the link.
      const fresh = await browser.newContext();
      try {
        const page = await fresh.newPage();
        await goto(page, `/tickets/${id}`);
        await expect(page).toHaveURL(`/tickets?id=${id}`);
      } finally {
        await fresh.close();
      }
    } finally {
      await context.close();
    }
  });

  test("opens a link of the original app's ticket page offline", async ({ browser, world }) => {
    const site = await world.site('Old links offline');
    const tech = await world.technician(site);
    const context = await browser.newContext();
    try {
      const app = await signedIn(context, tech.token);
      const title = unique('Linked');
      await app.create(title, site);
      await app.expectSynced();
      const id = await app.idOf(title);
      await shellCached(app.page);
      await app.page.close();

      // A new page while the device is offline: the service worker answers the link.
      await context.setOffline(true);
      const page = await context.newPage();
      await goto(page, `/tickets/${id}`);
      await expect(page).toHaveURL(`/tickets?id=${id}`);
      await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test('shows a status conflict from another device with its reason and the steps possible now', async ({
    browser,
    world,
  }) => {
    const site = await world.site('Status conflict');
    const alice = await world.technician(site);
    const bob = await world.technician(site);
    const aliceContext = await browser.newContext();
    const bobContext = await browser.newContext();
    try {
      const a = await signedIn(aliceContext, alice.token);
      const title = unique('Pump');
      await a.create(title, site);
      await a.expectSynced();
      const b = await signedIn(bobContext, bob.token);
      await expect(b.ticket(title)).toBeVisible();

      // Bob cancels it offline while Alice starts the work.
      await b.ticket(title).click();
      await bobContext.setOffline(true);
      await b.page.getByRole('button', { name: 'Set to cancelled' }).click();
      await expect(b.page.getByRole('heading', { name: 'Status: cancelled' })).toBeVisible();
      await a.ticket(title).click();
      await a.page.getByRole('button', { name: 'Set to in progress' }).click();
      await expect(a.page.getByRole('heading', { name: 'Status: in progress' })).toBeVisible();
      await a.expectSynced();

      await bobContext.setOffline(false);
      const refused = b.page.getByRole('region', { name: 'Changes the server refused' });
      await expect(refused).toContainText('Someone set the status to “in progress”');
      await expect(b.page.getByRole('heading', { name: 'Status: in progress' })).toBeVisible();
      await expect(b.status).toContainText('rejected changes');
      const actions = refused.getByRole('group');
      await expect(actions.getByRole('button')).toHaveText([
        'Set to done',
        'Set to open',
        'Set to cancelled',
        'Keep it',
      ]);

      // Bob still wants it cancelled: from the status it has now.
      await actions.getByRole('button', { name: 'Set to cancelled' }).click();
      await expect(refused).toBeHidden();
      await b.expectSynced();
      await expect(a.page.getByRole('heading', { name: 'Status: cancelled' })).toBeVisible();
    } finally {
      await aliceContext.close();
      await bobContext.close();
    }
  });

  test('names an icon that loads, also offline, and asks for no file the export lacks', async ({ browser, world }) => {
    const site = await world.site('Icon');
    const tech = await world.technician(site);
    const context = await browser.newContext();
    try {
      const missing: string[] = [];
      context.on('response', (res) => {
        if (res.status() === 404) missing.push(res.url());
      });
      const app = await signedIn(context, tech.token);
      await shellCached(app.page);
      const href = await app.page.locator('link[rel="icon"]').getAttribute('href');
      expect(href).toBe('/icon.svg');
      const served = await context.request.get(href ?? '');
      expect(served.status()).toBe(200);
      expect(served.headers()['content-type']).toBe('image/svg+xml');

      // From the service worker's cache once the device is offline, in a page it controls (it does not
      // claim the page that installed it).
      await app.page.close();
      await context.setOffline(true);
      const cold = new TicketsPage(await context.newPage());
      await cold.open();
      await expect(cold.page.locator('link[rel="icon"]')).toHaveAttribute('href', '/icon.svg');
      const offline = await cold.page.evaluate(async (url) => {
        const res = await fetch(url);
        return { ok: res.ok, type: res.headers.get('content-type') };
      }, href ?? '');
      expect(offline).toEqual({ ok: true, type: 'image/svg+xml' });
      // Nothing the pages ask for is missing (a page that names no icon makes browsers ask for /favicon.ico).
      expect(missing).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
