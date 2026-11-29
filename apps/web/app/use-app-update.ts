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
    let stopped = false;
    let watched: ServiceWorkerRegistration | undefined;
    // A worker that waits: one found when the page started, or one that installs while it is open.
    // Watched on the registration itself (MDN "ServiceWorkerRegistration: updatefound"): Serwist tells
    // only pages a worker controls, and a page of the first visit is not one.
    const check = () => {
      if (!stopped && watched?.waiting) setUpdate('ready');
    };
    // The worker that installs, also one that started before this page listened (a navigation looks
    // for a new worker before the page's scripts run).
    const onUpdateFound = () => watched?.installing?.addEventListener('statechange', check);
    const onControlling = (event: { isExternal?: boolean }) => {
      if (event.isExternal) setUpdate('activated');
    };
    serwist.addEventListener('controlling', onControlling);
    void registration().then((reg) => {
      if (stopped || !reg) return;
      watched = reg;
      reg.addEventListener('updatefound', onUpdateFound);
      onUpdateFound();
      check();
    });
    return () => {
      stopped = true;
      watched?.removeEventListener('updatefound', onUpdateFound);
      serwist.removeEventListener('controlling', onControlling);
    };
  }, []);

  const reload = useCallback(async () => {
    const reg = await registration();
    if (reg) {
      // The newest version, if the network allows; offline, one downloaded before may wait already.
      await reg.update().catch(() => undefined);
      if (reg.installing) await installed(reg.installing);
      const waiting = reg.waiting;
      if (waiting) {
        let reloaded = false;
        const reloadOnce = () => {
          if (reloaded) return;
          reloaded = true;
          window.location.reload();
        };
        // A page a worker controls switches to the new one (controllerchange); a page none controls
        // (opened before the first worker was active) never gets that event, so it reloads once the
        // new worker is active.
        navigator.serviceWorker.addEventListener('controllerchange', reloadOnce, { once: true });
        waiting.addEventListener('statechange', () => {
          if (waiting.state === 'activated' && !navigator.serviceWorker.controller) reloadOnce();
        });
        window.serwist?.messageSkipWaiting();
        return;
      }
    }
    window.location.reload();
  }, []);

  return { update, reload };
}
