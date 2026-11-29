'use client';

/**
 * What the app shows when its root layout fails (Next.js `global-error.js`, which replaces the layout
 * and so brings its own `<html>`). The user's changes are in IndexedDB, not in the page.
 */
export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: 'system-ui, sans-serif' }}>
        <div role="alert">
          <h1>FieldSync could not start</h1>
          <p>Your changes are kept on this device.</p>
          <button type="button" onClick={reset}>
            Try again
          </button>
        </div>
      </body>
    </html>
  );
}
