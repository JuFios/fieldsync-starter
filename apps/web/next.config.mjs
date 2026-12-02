import { randomUUID } from 'node:crypto';
import withSerwistInit from '@serwist/next';

// One revision for the pages of one build: the service worker downloads them again for every build
// (their content depends on the build's scripts), and keeps them otherwise.
const revision = randomUUID();

const withSerwist = withSerwistInit({
  swSrc: 'app/sw.ts',
  swDest: 'public/sw.js',
  // The pages are files of the export, not of `public`: listed here, so the app opens offline at any
  // of them, including a ticket created offline (`/tickets?id=…`, one page for every id), with the
  // payloads Next.js fetches to move between them without a reload. Given this list, Serwist does not
  // add the files of `public` itself, so the icon the pages name is listed too.
  additionalPrecacheEntries: ['/', '/tickets', '/404', '/index.txt', '/tickets.txt', '/icon.svg'].map((url) => ({
    url,
    revision,
  })),
  // The app registers the worker itself (see `use-app-update.ts`), to offer a new version instead of
  // switching to it under the user; and it syncs on `online` instead of reloading the page.
  register: false,
  reloadOnOnline: false,
  disable: process.env.NODE_ENV !== 'production',
});

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Development renders run effects twice, so an effect without its cleanup shows at once.
  reactStrictMode: true,
  transpilePackages: ['@fieldsync/sync-core'],
  // Static files only (Next.js "Static Exports"): every page reads its data in the browser, from
  // IndexedDB and the API, so nothing needs a Next.js server, and none runs.
  output: 'export',
  // The export cannot optimize images (no server), and the app shows none.
  images: { unoptimized: true },
};

export default withSerwist(nextConfig);
