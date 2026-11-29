import { spawnSync } from 'node:child_process';

/** Removes the container that served the web app (see playwright.config.ts), if it is still there. */
export default function stopWeb(): void {
  const name = process.env.E2E_WEB_CONTAINER;
  if (name) spawnSync('docker', ['rm', '--force', name], { stdio: 'ignore' });
}
