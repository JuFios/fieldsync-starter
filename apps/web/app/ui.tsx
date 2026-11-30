import { LoaderCircle, RadioTower } from 'lucide-react';
import type { ReactNode } from 'react';

/** The column every screen sits in: narrow enough to read, roomy on a phone. */
export function Page({ children }: { children: ReactNode }) {
  return <main className="mx-auto w-full max-w-3xl px-4 pt-6 pb-16 sm:px-6 sm:pt-10">{children}</main>;
}

/** The app's mark: its icon on an accent tile (decorative: the name is always written next to it). */
export function Brand({ large = false }: { large?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-grid place-items-center bg-indigo-600 text-white shadow-sm shadow-indigo-600/30 ${
        large ? 'size-12 rounded-xl' : 'size-8 rounded-lg'
      }`}
    >
      <RadioTower className={large ? 'size-6' : 'size-4'} strokeWidth={2.25} />
    </span>
  );
}

/** A screen of its own (signing in, a problem, an error): one card in the middle of the page. */
export function CenteredCard({ children }: { children: ReactNode }) {
  return (
    <main className="grid min-h-dvh place-items-center px-4 py-10">
      <div className="card w-full max-w-sm p-6 sm:p-8">{children}</div>
    </main>
  );
}

/** Something is on its way: a spinning ring next to what is awaited, announced politely. */
export function Waiting({ children }: { children: ReactNode }) {
  return (
    <p aria-live="polite" className="flex items-center gap-2 py-6 text-sm text-zinc-500">
      <LoaderCircle aria-hidden="true" className="size-4 text-indigo-500 motion-safe:animate-spin" />
      {children}
    </p>
  );
}

/** A quiet note in place of content that is not there (yet). */
export function EmptyNote({ children }: { children: ReactNode }) {
  return <p className="px-5 py-10 text-center text-sm text-zinc-500">{children}</p>;
}
