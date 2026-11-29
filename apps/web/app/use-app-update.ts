'use client';

import { useCallback, useEffect, useState } from 'react';
import type { Serwist } from '@serwist/window';

declare global {
  interface Window {
    /** Set by `@serwist/next` in production builds (it is disabled in development). */
    serwist?: Serwist;
  }
}

/**
 * Where the app stands with a newer version: `current` (none known), `ready` (a newer service worker
 * waits: reloading takes it), `activated` (another tab took it: this page still runs the previous
 * build's scripts).
 */
export type AppUpdate = 'current' | 'ready' | 'activated';

/** Registered once per page: `@serwist/window` refuses a second registration of its instance. */
let registered: Promise<ServiceWorkerRegistration | undefined> | undefined;

function registration(): Promise<ServiceWorkerRegistration | undefined> {
  // `window.serwist` exists in production builds only (`@serwist/next`, disabled in development).
  const serwist = typeof window === 'undefined' ? undefined : window.serwist;
  if (!serwist) return Promise.resolve(undefined);
  if (!registered) registered = serwist.register({ immediate: true }).catch(() => undefined);
  return registered;
}

/** Resolves once `worker` is installed (waiting), or failed to install. */
function installed(worker: ServiceWorker): Promise<void> {
  if (worker.state !== 'installing') return Promise.resolve();
  return new Promise((resolve) => {
    const onChange = () => {
      if (worker.state === 'installing') return;
      worker.removeEventListener('statechange', onChange);
      resolve();
    };
    worker.addEventListener('statechange', onChange);
  });
}

/**
 * Registers the service worker that keeps the app offline (`app/sw.ts`) and tells when a newer
 * version is there. A new version never takes over by itself (MDN "ServiceWorker lifecycle": a new
 * worker waits while pages use the old one): `reload()` asks it to (`SKIP_WAITING`) and reloads
 * once it controls the page, so no page runs scripts of two builds. Without one waiting it looks for
 * one first, and else simply reloads.
 */
export function useAppUpdate(): { update: AppUpdate; reload: () => Promise<void> } {
  const [update, setUpdate] = useState<AppUpdate>('current');

  useEffect(() => {
    const serwist = typeof window === 'undefined' ? undefined : window.serwist;
    if (!serwist) return;
    const onWaiting = () => setUpdate('ready');
    const onControlling = (event: { isExternal?: boolean }) => {
      if (event.isExternal) setUpdate('activated');
    };
    serwist.addEventListener('waiting', onWaiting);
    serwist.addEventListener('controlling', onControlling);
    void registration();
    return () => {
      serwist.removeEventListener('waiting', onWaiting);
      serwist.removeEventListener('controlling', onControlling);
    };
  }, []);

  const reload = useCallback(async () => {
    const reg = await registration();
    if (reg) {
      // The newest version, if the network allows; offline, one downloaded before may wait already.
      await reg.update().catch(() => undefined);
      if (reg.installing) await installed(reg.installing);
      if (reg.waiting) {
        navigator.serviceWorker.addEventListener('controllerchange', () => window.location.reload(), { once: true });
        window.serwist?.messageSkipWaiting();
        return;
      }
    }
    window.location.reload();
  }, []);

  return { update, reload };
}
