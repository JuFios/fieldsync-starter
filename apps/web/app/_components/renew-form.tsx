'use client';

import { KeyRound } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useRenew, type RenewOutcome } from '../_lib/sync-context';

/** What the user is told when a new token does not sign them in again. */
const REFUSALS: Readonly<Record<Exclude<RenewOutcome, 'renewed'>, string>> = {
  refused: 'The server does not accept this token either.',
  'other-user':
    'This token signs in another user. The changes on this device are not theirs: to switch users, sign out first.',
  'unknown-user':
    'FieldSync cannot tell whose data this device holds, so it cannot take a new token for it. Sign out to sign in again.',
  busy: 'The server is busy right now. Try again in a minute.',
  'update-required': 'FieldSync needs an update before it can check a token. Reload the app; your changes are kept.',
  failed: 'The server could not check the token. Try again later.',
  unreachable: 'The token could not be checked: the server cannot be reached. Try again once it can.',
  unavailable: 'The sign-in changed meanwhile. Try again.',
};

/**
 * Signing in again after the server stopped accepting the token (an administrator replaced it): the
 * new token is checked to sign in the same user, and the changes kept on this device are then sent
 * with it. Signing out instead would delete them.
 */
export function RenewForm() {
  const renew = useRenew();
  const [token, setToken] = useState('');
  const [checking, setChecking] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const typed = token.trim();
    if (!typed || checking) return;
    setChecking(true);
    setRefusal(null);
    renew(typed)
      .then((outcome) => {
        if (outcome === 'renewed') setToken('');
        else setRefusal(REFUSALS[outcome]);
      })
      .catch(() => setRefusal(REFUSALS.unreachable))
      .finally(() => setChecking(false));
  };

  return (
    <form onSubmit={submit} aria-label="Sign in again" className="flex w-full flex-col gap-2 sm:w-auto">
      <div className="flex gap-2">
        <label className="min-w-0 flex-1">
          <span className="sr-only">New access token</span>
          <input
            name="token"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="New access token"
            autoComplete="off"
            required
            className="field py-1.5 text-sm"
          />
        </label>
        <button type="submit" className="btn btn-primary btn-sm" disabled={checking}>
          <KeyRound aria-hidden="true" />
          {checking ? 'Checking…' : 'Sign in again'}
        </button>
      </div>
      {refusal && (
        <p role="alert" className="text-sm text-rose-600">
          {refusal}
        </p>
      )}
    </form>
  );
}
