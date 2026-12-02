import { expect, type Locator, type Page } from '@playwright/test';
import { goto } from './navigation';

/** The ticket list of the web app, as a user sees it. */
export class TicketsPage {
  readonly status: Locator;

  constructor(readonly page: Page) {
    this.status = page.getByRole('status');
  }

  async signIn(token: string): Promise<void> {
    await goto(this.page, '/');
    await this.page.getByPlaceholder('token').fill(token);
    await this.page.getByRole('button', { name: 'Sign in' }).click();
    await expect(this.page.getByRole('heading', { name: 'Tickets' })).toBeVisible();
  }

  /** Opens the app of a user who is signed in already (the token is in the browser). */
  async open(): Promise<void> {
    await goto(this.page, '/');
    await expect(this.page.getByRole('heading', { name: 'Tickets' })).toBeVisible();
  }

  async create(title: string, siteId: string): Promise<void> {
    await this.page.getByPlaceholder('New ticket title').fill(title);
    await this.page.getByLabel('Site').selectOption(siteId);
    await this.page.getByRole('button', { name: 'Create' }).click();
    await expect(this.ticket(title)).toBeVisible();
  }

  ticket(title: string): Locator {
    return this.page.getByRole('link', { name: title });
  }

  /** The id of a listed ticket, read from its link (`/tickets?id=…`). */
  async idOf(title: string): Promise<string> {
    const href = await this.ticket(title).getAttribute('href');
    const id = href === null ? null : new URL(href, this.page.url()).searchParams.get('id');
    if (!id) throw new Error(`the link of "${title}" names no ticket: ${href}`);
    return id;
  }

  async expectSynced(): Promise<void> {
    await expect(this.status).toHaveText('synced · 0 pending', { timeout: 20_000 });
  }
}
