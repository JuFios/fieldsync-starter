'use client';

import { ArrowRight, LogOut, RotateCw, Sparkles, TriangleAlert } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Brand, CenteredCard } from '../_components/ui';
import type { AppUpdate } from '../_lib/use-app-update';
import { isSendableToken } from './browser';
import type { Problem } from './open-client';

/** What each problem means for the user; the ones a reload solves come with a Reload button. */
const PROBLEMS = {
  storage:
    'This browser does not let FieldSync keep data on this device (private mode, or storage turned off), so it cannot work. Use a normal window, or allow site data.',
  blocked: 'FieldSync is open in another tab with an older version. Close that tab to continue.',
  outdated:
    'This device has data from a newer version of FieldSync. Reload to get that version; your changes are kept.',
  superseded:
    'A newer version of FieldSync is open in another tab. Reload this page to continue; your changes are kept.',
  closed:
    'The browser closed the data FieldSync keeps on this device (its site data was cleared, or storing failed). Reload to continue.',
} as const satisfies Record<Problem, string>;

function ReloadButton({ reload }: { reload: () => void }) {
  return (
    <button type="button" className="btn btn-primary" onClick={reload}>
      <RotateCw aria-hidden="true" />
      Reload
    </button>
  );
}

/** Why the app cannot work right now, and a reload where that solves it. */
export function ProblemCard({ problem, reload }: { problem: Problem; reload: () => void }) {
  return (
    <CenteredCard>
      <div role="alert" className="space-y-5">
        <span aria-hidden="true" className="grid size-10 place-items-center rounded-full bg-amber-50 text-amber-600">
          <TriangleAlert className="size-5" />
        </span>
        <p className="text-sm leading-relaxed text-zinc-700">{PROBLEMS[problem]}</p>
        {problem !== 'storage' && problem !== 'blocked' && <ReloadButton reload={reload} />}
      </div>
    </CenteredCard>
  );
}

export function SignInForm({ onSignIn }: { onSignIn: (token: string) => void }) {
  // A token no request can carry signs nobody in: said here, since the app would only find the
  // server unreachable (`fetch` refuses such a header as if the network failed).
  const [unsendable, setUnsendable] = useState(false);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const value = new FormData(e.currentTarget).get('token');
    // Surrounding spaces are no part of a token, as when signing in again (`RenewForm`).
    const token = typeof value === 'string' ? value.trim() : '';
    if (!token) return;
    const sendable = isSendableToken(token);
    setUnsendable(!sendable);
    if (sendable) onSignIn(token);
  };
  return (
    <CenteredCard>
      <form className="space-y-6" onSubmit={submit}>
        <div className="space-y-3">
          <Brand large />
          <h1 className="text-2xl font-semibold tracking-tight">FieldSync</h1>
          <p className="text-sm leading-relaxed text-zinc-500">
            Enter an access token (demo: admin-token, tech-a-token, tech-b-token).
          </p>
        </div>
        <div>
          <label className="block">
            <span className="field-label">Access token</span>
            <input
              name="token"
              placeholder="token"
              autoComplete="off"
              aria-invalid={unsendable}
              aria-describedby={unsendable ? 'token-problem' : undefined}
              className="field aria-invalid:border-rose-400 aria-invalid:focus:ring-rose-500"
            />
          </label>
          {unsendable && (
            <p id="token-problem" role="alert" className="mt-1.5 text-sm text-rose-600">
              No access token has these characters: check the keyboard layout.
            </p>
          )}
        </div>
        <button type="submit" className="btn btn-primary w-full">
          Sign in
          <ArrowRight aria-hidden="true" />
        </button>
      </form>
    </CenteredCard>
  );
}

export function AppHeader({
  onSignOut,
  disabled,
  signingOut,
}: {
  onSignOut: () => void;
  disabled: boolean;
  signingOut: boolean;
}) {
  return (
    <header className="sticky top-0 z-10 border-b border-zinc-200/70 bg-white/80 backdrop-blur-md">
      <div className="mx-auto flex h-14 w-full max-w-3xl items-center justify-between px-4 sm:px-6">
        <span className="flex items-center gap-2.5 text-[15px] font-semibold tracking-tight">
          <Brand />
          FieldSync
        </span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onSignOut} disabled={disabled}>
          <LogOut aria-hidden="true" />
          {signingOut ? 'Signing out…' : 'Sign out'}
        </button>
      </div>
    </header>
  );
}

/** A newer version of the app is ready, or another tab runs one: reload into it. */
export function UpdateBanner({ update, reload }: { update: Exclude<AppUpdate, 'current'>; reload: () => void }) {
  return (
    <div
      aria-live="polite"
      className="mb-6 flex flex-wrap items-center gap-x-4 gap-y-3 rounded-xl border border-indigo-200 bg-indigo-50/70 px-4 py-3 text-sm text-indigo-900"
    >
      <Sparkles aria-hidden="true" className="size-4 shrink-0 text-indigo-500" />
      <span className="min-w-0 flex-1">
        {update === 'ready'
          ? 'A new version of FieldSync is ready.'
          : 'FieldSync was updated in another tab; this page still runs the previous version.'}
      </span>
      <ReloadButton reload={reload} />
    </div>
  );
}
