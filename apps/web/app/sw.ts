/// <reference lib="webworker" />
import { Serwist, type PrecacheEntry, type SerwistGlobalConfig } from 'serwist';

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    // The precache manifest the build injects (`@serwist/next`).
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined;
  }
}

declare const self: ServiceWorkerGlobalScope;

/**
 * The app shell, offline: the pages and the hashed scripts and styles of this build are precached,
 * nothing else. No route caches responses at run time, so no answer of the API (other origin) and
 * no data of a site is ever kept here: the data lives in IndexedDB, per user. The one runtime route
 * answers links of the original app, `/tickets/<id>`, with the redirect nginx gives them online
 * (`nginx/templates/default.conf.template`), so they open offline too.
 *
 * A new version waits until the app asks it to take over (`SKIP_WAITING`, sent when the user chooses
 * to reload), so a page never runs scripts of two builds; it then removes the previous build's cache.
 */
/** A ticket page of the original app; the same pattern as nginx's redirect. */
const ORIGINAL_TICKET_PAGE = /^\/tickets\/([0-9a-f-]{36})$/;

const serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST ?? [],
  precacheOptions: {
    // One page for every ticket (`/tickets?id=…`), and the payloads Next.js fetches for client
    // navigation (`?_rsc=…`).
    ignoreURLParametersMatching: [/^id$/, /^_rsc$/],
    cleanupOutdatedCaches: true,
  },
  skipWaiting: false,
  clientsClaim: false,
  navigationPreload: false,
  runtimeCaching: [
    {
      matcher: ({ request, sameOrigin, url }) =>
        sameOrigin && request.mode === 'navigate' && ORIGINAL_TICKET_PAGE.test(url.pathname),
      handler: ({ url }) => {
        const id = ORIGINAL_TICKET_PAGE.exec(url.pathname)?.[1] ?? '';
        return Promise.resolve(Response.redirect(new URL(`/tickets?id=${id}`, url.origin).href, 301));
      },
    },
  ],
});

serwist.addEventListeners();
