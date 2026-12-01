'use client';

// The shared mutators check strings with String.prototype.isWellFormed (ES2024), which browsers that
// Next.js 14 supports by default (Safari 12+, Chrome 64+) may lack. Next.js does not polyfill it, so
// the specific polyfill is imported here, before the sync client is created.
import 'core-js/stable/string/is-well-formed';
import type { ReactNode } from 'react';
import { CenteredCard, Page, Waiting } from '../_components/ui';
import { ClientContext, ReloadContext, RenewContext } from '../_lib/sync-context';
import { useAppUpdate } from '../_lib/use-app-update';
import { AppHeader, ProblemCard, SignInForm, UpdateBanner } from './screens';
import { useSyncSession } from './use-sync-session';

/** The app around every page: the session, its sync client, and what the user sees without them. */
export function Providers({ children }: { children: ReactNode }) {
  const { session, client, problem, signingOut, signIn, signOut, renew } = useSyncSession();
  const { update, reload } = useAppUpdate();
  const reloadApp = () => void reload();

  if (problem !== null) return <ProblemCard problem={problem} reload={reloadApp} />;
  if (session === undefined) {
    return (
      <CenteredCard>
        <Waiting>Starting FieldSync…</Waiting>
      </CenteredCard>
    );
  }
  if (session === null) return <SignInForm onSignIn={signIn} />;

  return (
    <ReloadContext.Provider value={reloadApp}>
      <RenewContext.Provider value={renew}>
        <ClientContext.Provider value={client}>
          <AppHeader onSignOut={signOut} disabled={client === null || signingOut} signingOut={signingOut} />
          <Page>
            {update !== 'current' && <UpdateBanner update={update} reload={reloadApp} />}
            {children}
          </Page>
        </ClientContext.Provider>
      </RenewContext.Provider>
    </ReloadContext.Provider>
  );
}
