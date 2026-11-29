import { randomUUID } from 'node:crypto';
import type { Browser } from '@playwright/test';
import type { Pool } from 'pg';
import { pushAs } from './support/api';
import { TicketsPage } from './support/tickets-page';
import { expect, test } from './support/world';

/**
 * A change of access, or of a ticket's site, reaches the pages that are open (task 3.3.4): a revoked
 * site's tickets leave the list, a granted site's tickets come, a moved ticket leaves the old site's
 * technicians and reaches the new site's; and a reload shows the same.
 */

/** A ticket created by an admin in `site`, with a part, under a title that is unique to the test. */
async function adminTicket(token: string, site: string, label: string): Promise<{ id: string; title: string }> {
  const id = randomUUID();
  const title = `${label} ${id.slice(0, 8)}`;
  await pushAs(token, [
    { name: 'ticket.create', args: { id, siteId: site, title, description: '' } },
    { name: 'part.add', args: { id: randomUUID(), ticketId: id, siteId: site, name: 'Seal', quantity: 1 } },
  ]);
  return { id, title };
}

async function openAs(browser: Browser, token: string): Promise<TicketsPage> {
  const context = await browser.newContext();
  const tickets = new TicketsPage(await context.newPage());
  await tickets.signIn(token);
  await tickets.expectSynced();
  return tickets;
}

const revoke = (db: Pool, userId: string, site: string) =>
  db.query(`DELETE FROM user_sites WHERE user_id = $1 AND site_id = $2`, [userId, site]);
const grant = (db: Pool, userId: string, site: string) =>
  db.query(`INSERT INTO user_sites (user_id, site_id) VALUES ($1, $2)`, [userId, site]);

test('revoking a site removes its tickets from an open page, and they stay gone after a reload', async ({
  browser,
  world,
  db,
}) => {
  const north = await world.site('North');
  const south = await world.site('South');
  const admin = await world.admin();
  const tech = await world.technician(north, south);
  const kept = await adminTicket(admin.token, north, 'Kept');
  const revoked = await adminTicket(admin.token, south, 'Revoked');

  const tickets = await openAs(browser, tech.token);
  try {
    await expect(tickets.ticket(kept.title)).toBeVisible();
    await expect(tickets.ticket(revoked.title)).toBeVisible();

    await revoke(db, tech.id, south);
    await expect(tickets.ticket(revoked.title)).toHaveCount(0);
    await expect(tickets.ticket(kept.title)).toBeVisible();

    await tickets.open();
    await tickets.expectSynced();
    await expect(tickets.ticket(kept.title)).toBeVisible();
    await expect(tickets.ticket(revoked.title)).toHaveCount(0);
  } finally {
    await tickets.page.context().close();
  }
});

test('granting a site brings its tickets to an open page, and they stay after a reload', async ({
  browser,
  world,
  db,
}) => {
  const north = await world.site('North');
  const south = await world.site('South');
  const admin = await world.admin();
  const tech = await world.technician(north);
  const own = await adminTicket(admin.token, north, 'Own');
  const granted = await adminTicket(admin.token, south, 'Granted');

  const tickets = await openAs(browser, tech.token);
  try {
    await expect(tickets.ticket(own.title)).toBeVisible();
    await expect(tickets.ticket(granted.title)).toHaveCount(0);

    await grant(db, tech.id, south);
    await expect(tickets.ticket(granted.title)).toBeVisible();

    await tickets.open();
    await tickets.expectSynced();
    await expect(tickets.ticket(granted.title)).toBeVisible();
    await expect(tickets.ticket(own.title)).toBeVisible();
  } finally {
    await tickets.page.context().close();
  }
});

test("a ticket moved to another site leaves the old site's technician and reaches the new site's", async ({
  browser,
  world,
}) => {
  const north = await world.site('North');
  const south = await world.site('South');
  const admin = await world.admin();
  const ticket = await adminTicket(admin.token, north, 'Moved');

  const northPage = await openAs(browser, (await world.technician(north)).token);
  const southPage = await openAs(browser, (await world.technician(south)).token);
  try {
    await expect(northPage.ticket(ticket.title)).toBeVisible();
    await expect(southPage.ticket(ticket.title)).toHaveCount(0);

    await pushAs(admin.token, [{ name: 'ticket.move', args: { id: ticket.id, siteId: north, toSiteId: south } }]);
    await expect(northPage.ticket(ticket.title)).toHaveCount(0);
    await expect(southPage.ticket(ticket.title)).toBeVisible();

    await northPage.open();
    await northPage.expectSynced();
    await expect(northPage.ticket(ticket.title)).toHaveCount(0);
  } finally {
    await northPage.page.context().close();
    await southPage.page.context().close();
  }
});
