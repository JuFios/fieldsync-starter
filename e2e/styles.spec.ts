import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { TicketsPage } from './support/tickets-page';
import { expect, test } from './support/world';

/**
 * Collects the page's Content-Security-Policy violations: the policy allows this origin's
 * stylesheets only (`style-src 'self'`), so a style the app sets inline would show up here.
 */
async function recordViolations(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { cspViolations: string[] }).cspViolations = seen;
    document.addEventListener('securitypolicyviolation', (e) => seen.push(`${e.violatedDirective}: ${e.blockedURI}`));
  });
  return () => page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations);
}

/** Whether the app's stylesheet and its own copy of the Inter font are applied to the page. */
async function expectStyled(page: Page): Promise<void> {
  const createButton = page.getByRole('button', { name: 'Create' });
  // Only the stylesheet gives the primary button its accent (Tailwind's indigo, an oklch colour, a
  // lighter one while hovered) and its corners: an unstyled button has the browser's grey and square ones.
  await expect(createButton).toHaveCSS('background-color', /^oklch\(/);
  await expect(createButton).toHaveCSS('border-radius', '8px');
  await expect(page.locator('body')).toHaveCSS('font-family', /Inter/);
  // next/font serves the font with the app's files (its fallback is a local font): Inter itself is loaded.
  const interLoaded = await page.evaluate(async () => {
    await document.fonts.ready;
    return [...document.fonts].some(
      (f) => /Inter/.test(f.family) && !/Fallback/.test(f.family) && f.status === 'loaded',
    );
  });
  expect(interLoaded).toBe(true);
}

test.describe('the look of the app', () => {
  test('is styled under the Content-Security-Policy, online and from a cold start offline', async ({
    browser,
    world,
  }) => {
    const site = await world.site('Styles');
    const tech = await world.technician(site);
    const context = await browser.newContext();
    try {
      const app = new TicketsPage(await context.newPage());
      const violations = await recordViolations(app.page);
      await app.signIn(tech.token);
      await app.expectSynced();
      const title = `Styled ${randomUUID().slice(0, 8)}`;
      await app.create(title, site);
      await app.expectSynced();
      await expectStyled(app.page);
      await app.ticket(title).click();
      await expect(app.page.getByRole('heading', { level: 1, name: title })).toBeVisible();
      expect(await violations()).toEqual([]);
      await app.page.evaluate(async () => {
        await navigator.serviceWorker.ready;
      });
      await app.page.close();

      // The stylesheet and the font come from the service worker's cache when nothing comes from the network.
      await context.setOffline(true);
      const cold = new TicketsPage(await context.newPage());
      const coldViolations = await recordViolations(cold.page);
      await cold.open();
      await expectStyled(cold.page);
      expect(await coldViolations()).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

test.describe('the ticket card on a phone', () => {
  test('keeps the quantity of a part with a long name in view', async ({ browser, world }) => {
    const site = await world.site('Phone');
    const tech = await world.technician(site);
    const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
    try {
      const app = new TicketsPage(await context.newPage());
      await app.signIn(tech.token);
      const title = `Parts ${randomUUID().slice(0, 8)}`;
      await app.create(title, site);
      await app.ticket(title).click();
      // 91 characters: within the 100 a part name may have.
      const name = 'Thermostatic radiator valve with remote sensor and capillary tube, 2 m, for boiler room A12';
      expect(name).toHaveLength(91);
      await app.page.getByPlaceholder('Part name').fill(name);
      await app.page.getByRole('button', { name: 'Add part' }).click();
      const row = app.page.getByRole('listitem').filter({ hasText: name });
      await row.scrollIntoViewIfNeeded();
      // The quantity and the whole name are on screen, not cut off by the row: an element an
      // ancestor's overflow clips is not in the viewport (IntersectionObserver).
      await expect(row.getByText('1', { exact: true })).toBeInViewport({ ratio: 1 });
      await expect(row.getByText(name, { exact: true })).toBeInViewport({ ratio: 1 });
    } finally {
      await context.close();
    }
  });
});
