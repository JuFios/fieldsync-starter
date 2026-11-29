'use client';

/**
 * What a page shows when it fails to render (Next.js `error.js`). The user's changes are in IndexedDB,
 * not in the page, so trying again or reloading loses nothing that was stored.
 */
export default function PageError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div role="alert">
      <h1>Something went wrong on this page</h1>
      <p>Your changes are kept on this device.</p>
      <button type="button" onClick={reset}>
        Try again
      </button>{' '}
      <button type="button" onClick={() => window.location.assign('/')}>
        Back to all tickets
      </button>
    </div>
  );
}
