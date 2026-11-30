'use client';

import { ArrowLeft, RotateCw, TriangleAlert } from 'lucide-react';

/**
 * What a page shows when it fails to render (Next.js `error.js`). The user's changes are in IndexedDB,
 * not in the page, so trying again or reloading loses nothing that was stored.
 */
export default function PageError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div role="alert" className="card space-y-4 p-6">
      <span aria-hidden="true" className="grid size-10 place-items-center rounded-full bg-rose-50 text-rose-600">
        <TriangleAlert className="size-5" />
      </span>
      <div className="space-y-1">
        <h1 className="text-lg font-semibold tracking-tight">Something went wrong on this page</h1>
        <p className="text-sm text-zinc-500">Your changes are kept on this device.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-primary" onClick={reset}>
          <RotateCw aria-hidden="true" />
          Try again
        </button>
        <button type="button" className="btn btn-secondary" onClick={() => window.location.assign('/')}>
          <ArrowLeft aria-hidden="true" />
          Back to all tickets
        </button>
      </div>
    </div>
  );
}
