'use client';

import { RotateCw, TriangleAlert } from 'lucide-react';
import './globals.css';

/**
 * What the app shows when its root layout fails (Next.js `global-error.js`, which replaces the layout
 * and so brings its own `<html>` and styles). The user's changes are in IndexedDB, not in the page.
 */
export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en">
      <body>
        <main className="grid min-h-dvh place-items-center px-4 py-10">
          <div role="alert" className="card w-full max-w-sm space-y-4 p-6 sm:p-8">
            <span aria-hidden="true" className="grid size-10 place-items-center rounded-full bg-rose-50 text-rose-600">
              <TriangleAlert className="size-5" />
            </span>
            <div className="space-y-1">
              <h1 className="text-lg font-semibold tracking-tight">FieldSync could not start</h1>
              <p className="text-sm text-zinc-500">Your changes are kept on this device.</p>
            </div>
            <button type="button" className="btn btn-primary" onClick={reset}>
              <RotateCw aria-hidden="true" />
              Try again
            </button>
          </div>
        </main>
      </body>
    </html>
  );
}
