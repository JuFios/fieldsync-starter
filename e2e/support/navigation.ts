import { test, type Page, type Request } from '@playwright/test';

/** What Chromium reports for a request it aborted because the machine's network changed. */
const NETWORK_CHANGED = 'net::ERR_NETWORK_CHANGED';

/**
 * Loads a page with `go` (a navigation or a reload) and, when Chromium aborted one of the page's own
 * requests because the machine's network changed meanwhile, loads it once more. On a CI runner a
 * container's network interface coming up can do that: a script of the app is then missing, the
 * page never starts, and the test would only wait for its timeout. The second load is noted in the
 * report. Any other failure (an API the test cut off, a page offline) is left to the test.
 */
async function load(page: Page, what: string, go: () => Promise<unknown>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    let changed = false;
    const onFailed = (request: Request) => {
      if (request.failure()?.errorText === NETWORK_CHANGED) changed = true;
    };
    page.on('requestfailed', onFailed);
    try {
      await go();
    } catch (err) {
      if (attempt > 1 || !(err instanceof Error) || !err.message.includes(NETWORK_CHANGED)) throw err;
      changed = true;
    } finally {
      page.off('requestfailed', onFailed);
    }
    if (!changed || attempt > 1) return;
    test.info().annotations.push({ type: 'network changed', description: `${what} was loaded again` });
  }
}

/** `page.goto`, loaded again once if the machine's network changed meanwhile (see {@link load}). */
export function goto(page: Page, url: string): Promise<void> {
  return load(page, url, () => page.goto(url));
}

/** `page.reload`, loaded again once if the machine's network changed meanwhile (see {@link load}). */
export function reload(page: Page): Promise<void> {
  return load(page, 'the page', () => page.reload());
}
