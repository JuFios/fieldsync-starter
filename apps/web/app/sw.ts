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
 * no data of a site is ever kept here: the data lives in IndexedDB, per user.
 *
 * A new version waits until the app asks it to take over (`SKIP_WAITING`, sent when the user chooses
 * to reload), so a page never runs scripts of two builds; it then removes the previous build's cache.
 */
const serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST ?? [],
  precacheOptions: {
    // One page for every ticket (`/ticket?id=…`), and the payloads Next.js fetches for client
    // navigation (`?_rsc=…`).
    ignoreURLParametersMatching: [/^id$/, /^_rsc$/],
    cleanupOutdatedCaches: true,
  },
  skipWaiting: false,
  clientsClaim: false,
  navigationPreload: false,
});

serwist.addEventListeners();
