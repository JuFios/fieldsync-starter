import { defineConfig, devices } from '@playwright/test';
import { resolve } from 'node:path';

/**
 * End-to-end tests drive the production builds (`npm run build` first; the web app in Docker) in Chromium against a
 * dedicated database. DATABASE_URL names a maintenance database on the Postgres to use; the e2e
 * database (E2E_DATABASE, default fieldsync_<API port>_e2e; the name must end with _e2e) is
 * recreated and migrated on every run and kept afterwards for inspection. Runs at the same time on
 * one machine need ports of their own, so the default name keeps their databases apart too.
 */
const root = resolve(__dirname, '..');
const maintenanceUrl = process.env.DATABASE_URL;
if (!maintenanceUrl) {
  throw new Error('The e2e tests need DATABASE_URL, e.g. postgres://fieldsync:fieldsync@localhost:5432/fieldsync');
}
// The web bundle has the API URL compiled in (NEXT_PUBLIC_API_URL at build time); serve the API there.
const apiUrl = new URL(process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001');
const apiPort = apiUrl.port || (apiUrl.protocol === 'https:' ? '443' : '80');

const e2eUrl = new URL(maintenanceUrl);
e2eUrl.pathname = `/${process.env.E2E_DATABASE ?? `fieldsync_${apiPort}_e2e`}`;
// Read by the fixtures in the test workers, which write to the same database as the server.
process.env.E2E_DATABASE_URL = e2eUrl.toString();
const webPort = Number(process.env.E2E_WEB_PORT ?? 3000);
const webUrl = `http://localhost:${webPort}`;
const web = resolve(root, 'apps/web');
// The runtime image of apps/web/Dockerfile (its NGINX_IMAGE argument).
const NGINX_IMAGE = 'nginxinc/nginx-unprivileged:1.28-alpine';
const WEB_CONTAINER = `fieldsync-e2e-web-${webPort}`;
process.env.E2E_WEB_CONTAINER = WEB_CONTAINER;
// What the container serves: a copy of the export, which the update test changes like a new build.
const WEB_ROOT = resolve(__dirname, '.web-root');
process.env.E2E_WEB_ROOT = WEB_ROOT;

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  // No retries: a flaky e2e test is a defect to fix, not to hide.
  retries: 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  timeout: 30_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: webUrl,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] }, testIgnore: /app-update\.spec\.ts$/ },
    // Deploys a new build of the web app: after every other test, so none of them sees it.
    {
      name: 'app-update',
      use: { ...devices['Desktop Chrome'] },
      testMatch: /app-update\.spec\.ts$/,
      dependencies: ['chromium'],
    },
  ],
  // Removes the web container if stopping `docker run` left it behind (it would hold the port).
  globalTeardown: './support/stop-web.ts',
  webServer: [
    {
      command:
        'node e2e/support/create-database.mjs && node apps/server/dist/database/migrate.js && node apps/server/dist/main.js',
      cwd: root,
      url: `${apiUrl.origin}/health`,
      env: {
        DATABASE_URL: e2eUrl.toString(),
        E2E_MAINTENANCE_URL: maintenanceUrl,
        PORT: apiPort,
        SEED_DEMO: 'false',
        CORS_ORIGINS: new URL(webUrl).origin,
        // An open stream checks the user's access at every heartbeat: a revocation reaches an open
        // page within two seconds instead of fifteen, inside the tests' expect timeout.
        STREAM_HEARTBEAT_MS: '2000',
      },
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: 'pipe',
    },
    {
      // The web app as it ships: the static export (`npm run build`) in the nginx image of
      // apps/web/Dockerfile, with its configuration (headers, caching, redirects) mounted.
      command: [
        `docker rm --force ${WEB_CONTAINER} >/dev/null 2>&1;`,
        `rm -rf ${WEB_ROOT} && cp -R ${web}/out ${WEB_ROOT} &&`,
        // exec: the signal that stops the server reaches `docker run`, which stops the container.
        `exec docker run --rm --name ${WEB_CONTAINER} -p ${webPort}:8080 -e API_ORIGIN=${apiUrl.origin}`,
        `-v ${WEB_ROOT}:/usr/share/nginx/html:ro`,
        `-v ${web}/build/csp-script-hashes.conf:/etc/nginx/fieldsync/csp-script-hashes.conf:ro`,
        `-v ${web}/nginx/templates:/etc/nginx/templates:ro`,
        NGINX_IMAGE,
      ].join(' '),
      url: webUrl,
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
