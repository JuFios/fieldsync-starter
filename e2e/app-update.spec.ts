import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { TicketsPage } from './support/tickets-page';
import { expect, test } from './support/world';
import { reload } from './support/navigation';

/**
 * Deploys a new build: changes the service worker script the server serves, and waits until the
 * server serves it (a file system shared with a container may show the change late).
 */
async function deploy(script: string, page: Page): Promise<void> {
  const marker = `next build ${randomUUID()}`;
  appendFileSync(script, `\n// ${marker}\n`);
  await expect
    .poll(() => page.evaluate(async () => (await fetch('/sw.js', { cache: 'no-store' })).text()), { timeout: 20_000 })
    .toContain(marker);
}

// Both tests change the service worker the server serves: one at a time.
test.describe.configure({ mode: 'serial' });

/**
 * A new version of the web app is deployed while the app is open: its service worker waits, the app
 * offers the new version, and taking it keeps the queue. The new build is simulated by changing the
 * service worker script the server serves (playwright.config.ts: E2E_WEB_ROOT), as every build does.
 */
test('offers a new version once it is installed, and keeps the queue across the update', async ({ browser, world }) => {
  const root = process.env.E2E_WEB_ROOT;
  if (!root) throw new Error('E2E_WEB_ROOT is not set (see playwright.config.ts)');
  const script = join(root, 'sw.js');
  const deployed = readFileSync(script);
  const site = await world.site('Update');
  const tech = await world.technician(site);
  const context = await browser.newContext();
  try {
    const app = new TicketsPage(await context.newPage());
    await app.signIn(tech.token);
    await app.expectSynced();
    await app.page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    // An unsynced change, made with the version in use.
    await context.route('**/sync/push', (route) => route.abort());
    const kept = `Kept across the update ${randomUUID().slice(0, 8)}`;
    await app.create(kept, site);
    await expect(app.status).toContainText('1 pending');

    await deploy(script, app.page);
    // A navigation looks for a new service worker (the script is served without caching).
    await reload(app.page);
    const notice = app.page.getByText('A new version of FieldSync is ready.');
    await expect(notice).toBeVisible();
    // Until the user takes it, the page keeps the version it runs, across a reload too.
    const waitingState = () =>
      app.page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.waiting?.state);
    expect(await waitingState()).toBe('installed');
    await reload(app.page);
    await expect(notice).toBeVisible();
    expect(await waitingState()).toBe('installed');
    await expect(app.status).toContainText('1 pending');

    await app.page.getByRole('button', { name: 'Reload' }).click();
    await expect(notice).toBeHidden();
    await expect(app.ticket(kept)).toBeVisible();
    await expect(app.status).toContainText('1 pending');
    const after = await app.page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      return { waiting: registration?.waiting ?? null, controlled: navigator.serviceWorker.controller !== null };
    });
    expect(after).toEqual({ waiting: null, controlled: true });
  } finally {
    writeFileSync(script, deployed);
    await context.close();
  }
});

test('reloads into a new version from a page no service worker controls yet', async ({ browser, world }) => {
  const root = process.env.E2E_WEB_ROOT;
  if (!root) throw new Error('E2E_WEB_ROOT is not set (see playwright.config.ts)');
  const script = join(root, 'sw.js');
  const deployed = readFileSync(script);
  const site = await world.site('Update, first visit');
  const tech = await world.technician(site);
  const context = await browser.newContext();
  try {
    // The first visit: the worker installs and activates, but does not control this page.
    const app = new TicketsPage(await context.newPage());
    await app.signIn(tech.token);
    await app.expectSynced();
    await app.page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    expect(await app.page.evaluate(() => navigator.serviceWorker.controller)).toBeNull();
    // The first worker is no new version.
    const notice = app.page.getByText('A new version of FieldSync is ready.');
    await expect(notice).toBeHidden();

    await deploy(script, app.page);
    await app.page.evaluate(async () => {
      await (await navigator.serviceWorker.getRegistration())?.update();
    });
    await expect(notice).toBeVisible();
    const reloaded = app.page.waitForEvent('load');
    await app.page.getByRole('button', { name: 'Reload' }).click();
    await reloaded;
    // Reloaded under the new worker.
    expect(await app.page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
    await expect(notice).toBeHidden();
    await app.expectSynced();
  } finally {
    writeFileSync(script, deployed);
    await context.close();
  }
});
