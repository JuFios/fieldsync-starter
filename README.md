# FieldSync

An offline-first field-service platform: technicians open and update service tickets (and the
parts used) without connectivity; changes sync to an authoritative Postgres-backed server.

- [Overview](#overview)
- [Running](#running)
- [Configuration](#configuration)
- [Architecture & data flow](#architecture--data-flow)
- [Guarantees](#guarantees)
- [Decision records](#decision-records)
- [Found issues](#found-issues)
- [Changes to starter tests](#changes-to-starter-tests)
- [Simulation](#simulation)
- [Load test](#load-test)
- [Indexes](#indexes)
- [Observability](#observability)
- [Limitations & what we'd do differently](#limitations--what-wed-do-differently)

## Overview

| Path | What |
|---|---|
| `packages/sync-core` | Protocol types, shared mutators, sync client (runs in Node and the browser) |
| `apps/server` | NestJS API: push, pull, SSE stream, change-log GC; TypeORM for the pool, transactions and migrations, SQL queries |
| `apps/web` | Next.js (App Router) UI |
| `packages/sim` | The deterministic simulation engine: scenarios, faulty network, virtual clock, oracle (see [Simulation](#simulation)) |
| `packages/test-kit` | Test helpers shared by the test suites: `knownDefect` and its Jest reporter |
| `e2e` | Playwright end-to-end tests against the production builds |
| `ops/prometheus` | Alerting rules and their unit tests (see [Alerts](#alerts)) |
| `scripts` | `docker-smoke.sh` (image and stack checks), `scan-images.sh` (known vulnerabilities of the images), `sim-cli-smoke.sh` (the simulation command without a database), `audit-starter-tests.sh` (evidence for the starter test audit) |

The server is split into NestJS modules by feature (`apps/server/src/<module>/`): `sync` (the
controller of the sync routes, push, pull, snapshot, the change-log GC and the protocol version
guard), `notifications` (the event streams and the listener that fans changes out across instances),
`access` (authentication and the sites a user can access), `health` (liveness, readiness, graceful
HTTP shutdown), `observability` (metrics), `database` (SQL access, migrations, seed) and `config`;
`common` holds what every module uses (problem answers, validation, logging, request limits). The
application module imports the features and registers the global guards in their fixed order.

Protocol in brief:

1. The client queues named mutations with a per-client monotonic id and applies them optimistically.
2. `POST /sync/push` sends the queue; the server applies each mutation in a transaction.
3. `GET /sync/pull?cursor=N&clientId=…` returns changes with `version > N` for accessible sites;
   a cursor below the collected part of the log is answered 410 `RESET_REQUIRED`.
4. `GET /sync/snapshot` returns the live state page by page; a new client, and one that was reset,
   starts from it and then pulls the log from its watermark.
5. `GET /sync/stream` emits `poke` events so clients pull promptly, and heartbeats.
6. Every request names the protocol version it speaks (`FieldSync-Protocol`); the server tells an
   outdated client to update.
7. In the browser the client keeps its whole state (queue included) in IndexedDB, one database per
   user; one tab of the user talks to the server, the others follow it.

## Running

Requirements: Node 20.12 or newer within 20.x (`.nvmrc`), npm 10, Docker.

### With Docker

```bash
docker compose up --build
```

This starts Postgres, runs the migrations once (`migrate` service), then the API on
<http://localhost:3001> and the web app on <http://localhost:3000>; each service waits for the
previous one to be healthy (or, for `migrate`, finished). Postgres, the API and the web app
restart unless stopped, so the stack comes back after Docker restarts. Settings and host ports
come from the environment or a `.env` file in the repository root (see `.env.example`). Postgres
data lives in the `postgres-data` volume; `docker compose down -v` removes it. To revert the last applied
migration (see [Locally](#locally) for when and how a rollback uses it):
`docker compose stop server && docker compose run --rm migrate node apps/server/dist/database/migrate.js --revert`.

The images are multi-stage builds installed with `npm ci`. The server's runtime stage holds its
production dependencies and runs as `node`; the web app's is the static export of the Next.js app
served by `nginx-unprivileged` (uid 101, port 8080; no Next.js server runs, see
[Frontend](#frontend-339)). Both have healthchecks. `.dockerignore` keeps local `.env` files out of them. The original images ran as root
and copied whole package directories, local `.env` files included, and the original compose file
had no migration step; `scripts/docker-smoke.sh` plants canary `.env` files and checks all of this.

Demo tokens (with `SEED_DEMO=true`, the compose default): `admin-token` (all sites),
`tech-a-token` (North Plant), `tech-b-token` (South Plant).

### Locally

```bash
npm ci
docker compose up -d postgres
cp apps/server/.env.example apps/server/.env
npm run build
npm run migrate
npm start -w @fieldsync/server
npm run dev -w @fieldsync/web
```

The development server has no service worker (it is built for production only), so the app does
not open offline there; the e2e tests and the Docker image serve the production export.

The server refuses to start while migrations are pending; run `npm run migrate` after pulling
changes that add migrations. `npm run migrate -- --revert` reverts the last applied migration (one
per run; `--help` lists the options). To roll back a release: stop its servers, revert its
migrations with its own build (only that build has their `down` steps), then start the previous
release, which finds nothing pending. What reverting a
migration costs is in its decision record (for example, reverting the change-log floor needs every
client to reload, [3.3.6](#change-log-lifecycle-336); reverting the token hashes signs every user
out, [Token storage](#token-storage)).

With `API_DOCS_ENABLED=true` the server describes its API at <http://localhost:3001/docs>
(Swagger UI) and `/docs-json` (OpenAPI). Every route except `/health` needs
`Authorization: Bearer <token>`.

### Checks and tests

| Command | What it runs | Needs |
|---|---|---|
| `npm run lint` | ESLint with type information for all packages, the server, e2e and (via `next lint`) the web app; warnings fail | |
| `npm run format:check` | Prettier check (`npm run format` applies it); Markdown is formatted by hand | |
| `npm run typecheck` | `tsc --noEmit` for sync-core, test-kit, sim, server, web and e2e | |
| `npm run test:unit` | Unit tests of test-kit, sync-core, the web app (React Testing Library in jsdom, with a real sync client on a memory storage), the simulation engine and the server (every service method, with its collaborators replaced in the Nest testing module) | |
| `npm run test:integration` | Server tests on a real Postgres | `DATABASE_URL` |
| `npm run test:sim` | The simulation corpus against the real server on Postgres (see [Simulation](#simulation)) | `DATABASE_URL` |
| `npm run test:bench` | Push throughput through the change log's head (16 clients, 2000 mutations; `BENCH_CLIENTS`, `BENCH_MUTATIONS`): checks each mutation is applied once and prints mutations/s and latency percentiles; not part of `npm test` | `DATABASE_URL` |
| `npm run sim -- --help` | Local simulation search over any number of scenarios, with shrinking (see [Simulation](#simulation)) | `DATABASE_URL` |
| `npm run load` | The load scenario: 250 clients on two server instances with disconnections and failures, and the convergence check (`-- --profile smoke`: 200 clients, 20 s, as CI runs it; `-- --help`); see [Load test](#load-test) | `DATABASE_URL` |
| `npm test` | Unit, integration and simulation tests; database suites are skipped (with a notice) without `DATABASE_URL` | |
| `npm run test:e2e` | Playwright, Chromium, against the production builds (the web app in the nginx image the Docker image uses) | `npm run build`, `DATABASE_URL`, `npx playwright install chromium` once, Docker |
| `scripts/docker-smoke.sh` | Builds the images, checks them (non-root, no `.env` files, resource limits, restart policies) and starts the compose stack | Docker |
| `scripts/scan-images.sh IMAGE...` | Known vulnerabilities of the images (Trivy, report only; CI puts it in the job summary) | Docker |
| `scripts/audit-starter-tests.sh` | Reproduces the audit of the rewritten starter tests on two fixed versions (see [Changes to starter tests](#changes-to-starter-tests)) | `DATABASE_URL`, git history (not a shallow clone), npm: it installs its own dependencies |

CI installs from the committed lockfile with `npm ci` (the original repository had none and ran
`npm install`, so each run could resolve other versions), type-checks every package (the original
`typecheck` skipped the web app), runs ESLint with type information and fails on warnings, and
checks the formatting. Static checks with the unit tests, the build and the alerting rules
(`promtool`), the Postgres 16 suites (`REQUIRE_DB=1`) with the simulation corpus, the push benchmark
and the smoke profile of the load test, the simulation command on three operating systems, the e2e
tests and the Docker check are separate jobs.

`DATABASE_URL` names a maintenance database, e.g.
`postgres://fieldsync:fieldsync@localhost:5432/fieldsync` with `docker compose up -d postgres`.

- **Integration tests** never touch that database's data. Global setup creates a template
  database and migrates it once per run; every test file then gets its own clone
  (`CREATE DATABASE … TEMPLATE`, about 30 ms) and drops it afterwards, so files cannot see each
  other's data and each one behaves the same alone or in any worker. Fixtures write straight to
  the database, independently of the server code under test. The server under test is the real
  application module, built with `Test.createTestingModule` and `app.init()` and called through
  supertest, as the NestJS testing documentation describes; its settings go through the
  production validation but come from the test, not from the process environment. With `REQUIRE_DB=1` (set in CI) a missing `DATABASE_URL` fails
  the run instead of skipping the suites.
- **E2e tests** recreate and migrate a dedicated database (`E2E_DATABASE`, default
  `fieldsync_<API port>_e2e`, so runs on one machine, which need ports of their own, never share
  one; the name must end with `_e2e`, so no other database can be dropped by mistake) on every run, start the built server, serve a copy of the web export with the nginx configuration of
  the Docker image (in a container, `nginxinc/nginx-unprivileged`), and give every test its own
  sites and users. The test of a new web version runs last (its own Playwright project), since it
  changes the served service worker the way a deployment does. The web bundle has the API URL compiled in: build with the default
  `NEXT_PUBLIC_API_URL` (`http://localhost:3001`) and keep ports 3000 and 3001 free, or build
  with another one (for example `http://localhost:3101`) and run with the same
  `NEXT_PUBLIC_API_URL` and a web port of its own (`E2E_WEB_PORT=3100`).
- **Known-defect tests.** A defect that is reproduced but fixed by a later change is tracked with
  `knownDefect({ id, owner, reason }, name, body)` (the owner is the area whose change fixes it, e.g. `access-control`) from `@fieldsync/test-kit`. The body asserts the
  correct behaviour. The test passes only while the body fails with an assertion error; any other
  error fails it (a broken harness must not look like a reproduced defect), and a body that passes
  fails it with "defect F-NN appears fixed - flip it". Only the assertion that shows the defect uses
  `expect`; every setup check in the body uses `precondition()`, whose failure is never taken for
  the defect. Every run prints the open known defects, and CI lists them in the job summary.

## Configuration

The server reads its settings once at startup (`@nestjs/config`) and validates all of them before
any other module is built; any invalid value stops it with a list of every problem, for example:

```
Invalid configuration:
  - PORT must be an integer from 1 to 65535 (got "x")
  - GC_INTERVAL_MS must be an integer from 1000 to 2147483647 (got "1h")
```

The original server read each setting as `Number(process.env.X ?? default)` without a check:
`GC_INTERVAL_MS=1h` became `NaN`, which `setInterval` treats as 1 ms, so the change-log `DELETE`
ran about once a millisecond (`config.spec.ts`).

The three database timeouts are sent as session settings when each connection of the server's pool
opens (node-postgres connection parameters), not set for the whole database: PostgreSQL advises
against `lock_timeout` and `statement_timeout` in `postgresql.conf`. `npm run migrate` takes
`DB_LOCK_TIMEOUT_MS` and `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` but not `DB_STATEMENT_TIMEOUT_MS`: an
index built concurrently or a constraint validated on a large table may run far longer than a
request, but a migration must not wait long for a lock. DDL that needs an `ACCESS EXCLUSIVE` lock
(`ADD COLUMN`, `ADD`/`DROP CONSTRAINT`) waits behind any other client's transaction on the table
(`pg_dump`, a report, an open `psql` session), and Postgres queues every later request to the table
behind it, so the server would answer 503 for as long as that transaction lasts. A concurrent index
build waits for every older transaction in the database, and that wait is a lock wait too.

A migration that does not get its lock in time fails with `canceling statement due to lock timeout`
and is not recorded. Find the transaction that holds the table (`pg_stat_activity`,
`pg_blocking_pids()`), let it finish or end it, and run `npm run migrate` again: every migration may
be run again after a failure part way (a concurrent index build that was cut off leaves an invalid
index, which the next run drops and builds again).

Values come from the environment, then from `.env` in the working directory (`apps/server/.env`
for `npm start -w @fieldsync/server`) when present; the environment wins. Blank values count as
unset. `npm run migrate` reads the same variables with the same rules. Only the variables in the
table are taken from `.env`; anything else there (for example libpq's `PG*` defaults) does not
reach the process, so connection settings belong in `DATABASE_URL`. `DATABASE_URL` is a secret: it is never logged or echoed in
errors.

| Server variable | Default | Valid values | Meaning |
|---|---|---|---|
| `PORT` | `3001` | 1–65535 | HTTP port of the API |
| `DATABASE_URL` | required | A `postgres://` or `postgresql://` connection string (libpq rules, e.g. `?host=/var/run/postgresql` for a Unix socket) | Database connection; every connection setting, TLS included (`sslmode`, ...), belongs in it |
| `DB_POOL_MAX` | `20` | 1–1000 | Maximum connections in the server's pool |
| `DB_LOCK_TIMEOUT_MS` | `2000` | 1–600000 | Longest wait for one lock on a server connection (`lock_timeout`). A writer that waits longer, for example behind a transaction that hangs while holding the change log's head, gets a 503 with `Retry-After` and retries. `npm run migrate` waits for its locks this long too |
| `DB_STATEMENT_TIMEOUT_MS` | `15000` | 1–3600000 | Longest run of one statement on a server connection (`statement_timeout`); a page of the log or a mutation takes milliseconds |
| `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` | `10000` | 1–3600000 | Postgres ends a server or `npm run migrate` session that idles inside a transaction this long (`idle_in_transaction_session_timeout`), rolling it back and freeing its locks |
| `SEED_DEMO` | `false` | `true`, `false` | Insert demo sites, users and well-known tokens on startup (development only); the server logs a warning while it is on |
| `CHANGELOG_RETENTION_SECONDS` | `604800` | 3600–2147483647 | Change-log entries older than this are removed by the GC, oldest first. A client whose cursor falls behind them is reset (410) and reloads from a snapshot. At least an hour: a snapshot must finish within the retention (see [3.3.6](#change-log-lifecycle-336)) |
| `MUTATION_RESULT_RETENTION_SECONDS` | twice `CHANGELOG_RETENTION_SECONDS`, at least `1209600` | 3600–2147483647, ≥ `CHANGELOG_RETENTION_SECONDS` | Results of rejected mutations (and of applied ones that changed nothing) are kept this long, so a retried copy is answered with the same rejection; after it a rejection keeps only its code. Results of applied mutations go with the log entries of their changes |
| `GC_BATCH_SIZE` | `5000` | 100–100000 | Most change-log entries one GC transaction removes |
| `STREAM_HEARTBEAT_MS` | `15000` | 1000–60000 | Heartbeat interval of an idle notification stream. Clients treat a stream silent for three intervals as dead and reconnect; the HTML standard suggests a keep-alive "every 15 seconds or so" against proxies that drop idle connections |
| `STREAMS_PER_USER` | `5` | 1–100 | Most notification streams one user may have open at once on one server instance; one more is answered 429 with `Retry-After` before it opens, and that device pulls at every attempt to open one instead. A browser keeps one stream for all its tabs, so this counts devices |
| `THROTTLE_IP_PER_MINUTE` | `1200` | 1–1000000 | Requests per client address and minute, counted before the token is checked: every request authenticates, so this bounds the token lookups of guessed credentials |
| `THROTTLE_WRITE_PER_SECOND`, `THROTTLE_WRITE_PER_MINUTE` | `20`, `600` | 1–100000, 1–1000000 | Writes (push, retiring a client id) per user |
| `THROTTLE_READ_PER_SECOND`, `THROTTLE_READ_PER_MINUTE` | `50`, `3000` | 1–100000, 1–1000000 | Reads (pull, snapshot, `/me`) per user |
| `THROTTLE_STREAM_PER_MINUTE` | `10` | 1–100000 | Notification stream connections per user |
| `TRUST_PROXY` | `false` | `false`, a number of hops from 1 to 10, or a comma-separated list of addresses, subnets, `loopback`, `linklocal`, `uniquelocal` | Which proxies may name the client's address in `X-Forwarded-For` (Express `trust proxy`). Only the per-address limit uses it; behind a proxy without it every client counts as the proxy's address |
| `CORS_ORIGINS` | `http://localhost:3000` | A comma-separated list of origins without a path | Browser origins allowed to read the API's answers (the web app's origin). Clients outside a browser send no `Origin` and are not affected |
| `GC_INTERVAL_MS` | `3600000` | 1000–2147483647 | How often the GC runs. At least a second, so a millisecond/second mix-up cannot turn the GC into a load test; at most what `setInterval` accepts |
| `JSON_BODY_LIMIT_BYTES` | `2097152` | 1048576–67108864 | Largest JSON request body. Never below the 1 MiB the client puts in one push (`MAX_PUSH_BODY_BYTES`), so its batches are not refused for their size |
| `API_DOCS_ENABLED` | `false` | `true`, `false` | Serve the OpenAPI description at `/docs-json` and Swagger UI at `/docs`, without a token. Off by default so the API surface is not published by accident |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` (any case) | Lowest level written to the JSON log on stdout (see [Observability](#observability)) |
| `METRICS_PORT` | `9464` | 0–65535, not `PORT` | Port of the Prometheus endpoint `GET /metrics`, apart from the API so that the API's port never serves it; 0 takes a free port |
| `METRICS_HOST` | `127.0.0.1` | An IPv4 or IPv6 address or a host name | Address the metrics endpoint listens on; the loopback interface unless set, so it is not on the network by accident (compose sets `0.0.0.0` inside its network and publishes nothing) |
| `LISTEN_HEALTHCHECK_MS` | `10000` | 1000–60000 | How often the connection that listens for change notifications is checked with a query. A connection a network device dropped silently reports no error; the check finds it, the server reconnects and pokes every stream |

In Docker compose every service has a memory and CPU limit (Postgres 2 CPUs and 1 GiB, the Node
services 1 CPU and 512 MiB), and the Node services set `--max-old-space-size=384` so V8 collects
garbage before the container reaches its limit. Change them in `docker-compose.yml` for larger
data sets.

A request over one of the request limits is answered 429 with the problem code
`TOO_MANY_REQUESTS` and `Retry-After`; the limits are kept in each instance's memory (see
[Rate limiting](#rate-limiting)). The defaults let a client that comes back after weeks offline push
2000 queued mutations and read a snapshot of a large site without a 429 (`rate-limit.spec.ts`).

Docker compose reads `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `BIND_ADDRESS`,
`POSTGRES_PORT`, `SERVER_PORT`, `WEB_PORT`, `SEED_DEMO`, `LOG_LEVEL`, `CORS_ORIGINS` (default: the web app's
origin, `http://localhost:${WEB_PORT}`) and `NEXT_PUBLIC_API_URL` (all with defaults; see
`.env.example`). Ports are published on `127.0.0.1` unless `BIND_ADDRESS` says
otherwise, since the defaults include a well-known database password and demo tokens; the web
bundle calls the API on `SERVER_PORT` unless `NEXT_PUBLIC_API_URL` is set. The web app has one setting, `NEXT_PUBLIC_API_URL`, compiled into the bundle at
build time (`apps/web/.env.example`); the web image also puts that origin in its
Content-Security-Policy (`connect-src`), so the pages can call that API and no other server.

Test settings (`DATABASE_URL`, `REQUIRE_DB`, `E2E_DATABASE`, `E2E_WEB_PORT`) are described in the
root `.env.example`.

## Architecture & data flow

One Postgres database holds the state and is the only shared component: any number of server
instances serve any client, and none keeps state another one needs (request limits aside, see
[Rate limiting](#rate-limiting)). A client talks to the server over three HTTP routes and one
event stream:

```mermaid
flowchart LR
  subgraph Browser["Browser (one leading tab per user)"]
    UI["Action of the user"] --> Q["IndexedDB: queue + base state<br/>(one IDB transaction per write)"]
    Q --> SC["SyncClient"]
  end
  SC -- "POST /sync/push (batch)" --> P
  SC -- "GET /sync/pull?cursor" --> PL
  SC -- "GET /sync/snapshot (pages)" --> SN
  ST -- "SSE: ready, poke, heartbeat" --> SC
  subgraph Server["Server instance (any of N)"]
    P["PushService"]
    PL["PullService"]
    SN["SnapshotService"]
    L["ChangeListener<br/>(LISTEN, own connection)"] --> ST["StreamService<br/>(local streams)"]
    GC["GC (SKIP LOCKED)"]
  end
  subgraph DB["Postgres"]
    TX["Transaction per mutation:<br/>lock client row, mutator in a savepoint,<br/>pg_notify per site, log_head + change_log<br/>+ result + last_mutation_id"]
    LOG[("change_log, entities,<br/>mutation_results, log_floor")]
  end
  P --> TX --> LOG
  TX -. "NOTIFY, delivered after COMMIT,<br/>in commit order" .-> L
  PL -- "REPEATABLE READ, read-only:<br/>head, floor, page, lastMutationId" --> LOG
  SN -- "REPEATABLE READ, read-only:<br/>keyset page + head" --> LOG
  GC -- "short transactions:<br/>prefix of the log, floor" --> LOG
```

The path of one change, with the transaction boundaries and the places where it can fail:

```mermaid
sequenceDiagram
  autonumber
  participant W as Writer (tab + IndexedDB)
  participant A as Instance A
  participant DB as Postgres
  participant B as Instance B
  participant R as Reader (stream on B)
  W->>W: mutate: apply optimistically, queue in IndexedDB (1)
  W->>A: POST /sync/push (2)
  rect rgb(235, 240, 250)
  note over A,DB: one transaction per mutation (3)
  A->>DB: lock the client row, check the id, mutator in a savepoint
  A->>DB: pg_notify(site), then log_head + change_log + result + last_mutation_id
  A->>DB: COMMIT
  end
  A-->>W: result per mutation (4)
  DB-->>B: notification, after the commit (5)
  B-->>R: poke (merged within 250 ms) (6)
  R->>B: GET /sync/pull?cursor (7)
  B->>DB: one read-only REPEATABLE READ transaction
  B-->>R: changes, nextCursor, lastMutationId
  R->>R: rebase the queue on the new base, store it in one IDB transaction (8)
```

| Step | What can fail | What happens |
|---|---|---|
| 1 | The tab closes or the device loses power | The mutation is in IndexedDB once `mutate` resolved; the next start pushes it ([3.3.3](#offline-first-client-333)) |
| 2, 4 | The request or its answer is lost, duplicated or cut | The client sends the batch again; a copy is answered with the original result (effectively once, below) |
| 3 | The server process dies, the connection drops, a lock wait times out | The transaction rolls back as a whole: no row, log entry, result or notification of it remains (`process-crash.spec.ts`); a transient failure is answered 503 with `Retry-After` |
| 3 | The mutator refuses | The rejection is recorded in the same place in the order and the queue moves on ([3.3.1](#protocol-correctness-331)) |
| 5 | B is not listening (its connection dropped, a failover) | B is not ready; once it listens again it pokes all of its streams, so every reader pulls (`two-instances.spec.ts`) |
| 6 | The stream breaks or stays silent | The client reopens it with backoff; `ready` makes it pull ([3.3.3](#offline-first-client-333)) |
| 7 | The cursor is below the collected part of the log, or ahead of the head after a restore | 410 `RESET_REQUIRED`: the client reloads from a snapshot ([3.3.6](#change-log-lifecycle-336)) |
| 8 | The tab dies while storing | Base, cursor and queue are written in one IndexedDB transaction: before or after, never between |

Pokes carry no data and correctness never depends on them; they only make a client pull sooner.
What does depend on the database: the log head is a single row taken as the last statement of every
mutation, so writes are serialized for the tail of each transaction, and the notification queue of
Postgres must not fill up (see [Observability](#observability)).

## Guarantees

What holds, under which conditions, and what proves it.

| Subject | Guarantee | Conditions | Where | Evidence |
|---|---|---|---|---|
| **Order of changes** | Every change gets a version, and versions become visible in commit order without gaps: a reader that has seen version *v* has seen every change up to *v*. A client applies changes in version order | Postgres with READ COMMITTED writers (the server's) | `finishMutation` (`log_head` as the last statement, locked until commit), `PullService` | `commit-order.spec.ts` (concurrent commits in any order), `pull-snapshot.spec.ts` |
| **Delivery of changes** | **At least once and complete**: every change of a site the user can access reaches the client by pull, after any number of lost or repeated requests; applying a change twice is harmless (rows are replaced by key) | The client's cursor is at or above the log's floor; otherwise it is answered 410 and reloads from a snapshot, which with the log after its watermark gives the same state | `PullService`, `SnapshotService`, `log_floor` | `log-compaction.spec.ts`, `snapshot.spec.ts`, the simulation's convergence property on every profile |
| **Notifications (pokes)** | **At most once per announcement, best effort**: sent only after the change committed, in commit order, to every instance's streams; merged within 250 ms; may be lost | Lost on a broken stream or a dropped listening connection; covered by `ready` on every (re)connected stream and a poke to every stream once an instance listens again | `announceChanges`, `ChangeListener`, `StreamService` | `two-instances.spec.ts`, `stream.spec.ts`, [Load test](#load-test) |
| **Application of a mutation** | **Effectively once** = at-least-once sending + deduplication: a mutation is applied at most once however many copies arrive, at once or later, and every copy is answered with the original outcome; it is applied or rejected as a whole, never in part | The client keeps its queue (IndexedDB) and its client id; the outcome of a copy is kept for `MUTATION_RESULT_RETENTION_SECONDS` (after that, an applied copy is answered `duplicate`, and the client was reset long before; a rejected one keeps its code for good); a retired client id applies nothing new (410 `CLIENT_RETIRED`) | `PushService.applyOne` (client row `FOR UPDATE`, savepoint, `mutation_results`) | `duplicates.spec.ts` (50 parallel copies), `client-ids.spec.ts`, `rejections.spec.ts`, `process-crash.spec.ts`; the simulation's quantity and rejection properties under duplicated, held and retried requests |
| **Queue of a client** | No mutation `mutate` resolved for is lost, and they reach the server in the order they were made; a rejected one does not block the ones after it | Persistent storage is not evicted by the browser ([3.3.3](#offline-first-client-333)) | `SyncClient`, `IdbSyncStorage` | sync-core `client.spec.ts`, `tabs.spec.ts`, `reload.spec.ts`; e2e `offline-client.spec.ts` |
| **Convergence** | Once queues are drained and the network is healed, every client holds exactly the server's rows of the sites its user can access | No mutation stays queued (a client that never comes back holds what it had) | the whole protocol | simulation (6 profiles × 1000 runs), [Load test](#load-test) (250 clients, two instances, failures) |
| **Access** | No answer, poke or client state carries data of a site the user cannot access; writes are checked against the rows in the database | A revocation reaches an open stream within a heartbeat | [3.3.4](#partial-replication-and-access-334) | `access-matrix.spec.ts`, `stream-access.spec.ts`, simulation `access` |

## Decision records

### Data access: TypeORM

**Context.** The original server used `pg` directly: a pool, raw SQL, a hand-written
`BEGIN`/`COMMIT`/`ROLLBACK` helper and the whole schema run with `CREATE … IF NOT EXISTS` on every
startup. There was no record of the schema version and no way to evolve it. When `ROLLBACK` failed
too, the transaction helper reported that failure instead of the error that had caused it; and
neither the pool nor its clients had an `error` listener, so a connection that Postgres dropped (a
restart, a failover, an idle-session timeout) ended the Node process. The task allows an ORM if the
choice is justified.

**Options.**

1. Keep `pg`, add a migration runner of our own.
2. TypeORM as the connection, transaction and migration layer; queries stay SQL.
3. TypeORM with entities and repositories.

**Decision: option 2.** TypeORM provides versioned migrations with a migrations table, one
transaction per migration with a per-migration opt-out (needed for `CREATE INDEX CONCURRENTLY`),
`QueryRunner` transactions and savepoints, and a pool that handles dropped connections. No
entities: the sync protocol depends on exact SQL (row locks, `ON CONFLICT`, `RETURNING`, and later
savepoints, keyset snapshots and advisory locks), the index tests check the plans of exactly these
statements, and entities would describe the schema a second time next to the migrations, for a
handful of trivial reads.

**What we built on top, and why.**

- `Sql` interface with one result shape, `{ rows, rowCount }`. TypeORM's raw `query()` returns
  rows for `SELECT`/`INSERT` but `[rows, count]` for `UPDATE`/`DELETE`; the structured result
  avoids that trap, and the services changed only from `db.pool.query` to `db.query`.
- `Db.tx`: commits or rolls back, logs a failed rollback instead of throwing it so the original
  error reaches the caller (TypeORM's `rollbackTransaction` throws), and always releases
  (`transactions.spec.ts`). An `AggregateError` of both would change the error type every caller
  sees.
- The pool and every query runner listen for connection errors: the request that used a dropped
  connection fails with 500, the server keeps serving and the transaction leaves no partial write
  (`connection-loss.spec.ts`).
- `npm run migrate` holds a Postgres advisory lock: TypeORM takes no lock, so two processes would
  both apply the same pending migrations. The lock has a connection of its own, outside the pool,
  with idle-session and statement timeouts switched off (it is idle while the migrations run) and
  TCP keepalive on. It is a session-level lock, so `migrate` must reach Postgres directly or through
  a pooler in session mode; behind transaction pooling (e.g. PgBouncer's transaction mode) it would
  protect nothing. A run waits at most
  10 minutes for another one and then fails with a message naming the lock, so a stuck run cannot
  hang later deploys silently. If the lock connection is lost anyway, the run still reports what it
  applied and warns that another run may have run at the same time. `--revert` takes the same lock
  and reverts the migration applied last (TypeORM's choice, by the order applied), in a transaction,
  or without one for a migration marked `transaction = false`: TypeORM's `undoLastMigration` uses
  the mode it is given and ignores the migration's own, and `DROP INDEX CONCURRENTLY` cannot run in
  a transaction. A migration missing from the build (the database is newer than the code) is
  refused, changing nothing (`migrations.spec.ts`, "reverting").
- `migrationsTransactionMode: 'each'`: in the default `all` mode TypeORM refuses any migration
  that sets `transaction = false`.
- A TypeORM logger that never writes query parameters (they carry tokens and user data).
- The initial migration is the original schema, idempotent, so it adopts a database created by the
  original server without changing its schema or data (tested on a populated database).

**Wiring.** The server gets its `DataSource` from `@nestjs/typeorm` (`TypeOrmModule.forRootAsync`
with options from the validated configuration), which initializes it on startup and closes it on
shutdown; `Db` wraps the injected `DataSource`. The module retries a failed connection 9 times,
3 s apart, on any error by default (a wrong password included); `toRetry: () => false` turns that
off, so a server that cannot reach its database fails at once with the driver's error and the
process manager restarts it (tested: a wrong password fails in well under 2 s). The migration
command is a Nest standalone application with the same configuration and data source modules.
One options factory (`dataSourceOptions`) serves the server, the migration command and the tests
that need a `DataSource` outside Nest.

**Safety of the switch.** The characterization tests of the HTTP API and the access tests were
written against the `pg` implementation and pass unchanged after the switch
(`git diff a9c598a 291d9bb -- apps/server/test/integration/sync.characterization.spec.ts` is
empty).

**Remaining limitations.** TypeORM's `QueryFailedError` carries the failed query's parameters,
so nothing may log whole error objects: the log keeps an allow-list of an error's fields and
redacts `parameters` as well (see [Logs](#logs)), and the migration command prints messages only.
TypeORM is pinned to an exact version because `Db.tx` relies on how it releases broken
connections, which is covered by tests.

### Request pipeline

Authentication is a global guard (`APP_GUARD`): every route requires a bearer token unless it is
marked `@Public()` (only `/health`), so a new route cannot be left open by omission. A global
`ValidationPipe` (`APP_PIPE`, `whitelist`, `transform`) validates DTO-typed parameters (`stopAtFirstError`: one
message per invalid field, the type check first, so a value of the wrong type is named for its type); the push body and the pull query are DTOs, the arguments of a mutation
are checked by the shared mutators in `sync-core`. A global filter (`APP_FILTER`) answers every
error as a problem document (RFC 9457). Both are
registered in the module, as the NestJS documentation recommends, so in-process test applications
get them too. Which sites a user may read or write is decided per row from the database, inside the
services, not by a route guard (see [3.3.4](#partial-replication-and-access-334)).

The authentication guard reads the token from the `Authorization` header only (F-41). A request
limit guard runs twice, before it (per client address) and after it (per user); see
[Rate limiting](#rate-limiting). Helmet sets the security headers on every answer, first among the
middleware: the JSON API allows nothing to load or frame it (`Content-Security-Policy: default-src
'none'; frame-ancestors 'none'`, `Referrer-Policy: no-referrer`, `nosniff`, HSTS; OWASP REST Security
Cheat Sheet), Swagger UI keeps Helmet's default policy without `upgrade-insecure-requests`, which
would break it over plain HTTP. CORS answers only the origins in `CORS_ORIGINS` (NestJS "CORS":
without an `origin` list every origin gets `*`) and exposes `Retry-After` and `X-Request-Id`.

### Server configuration

`@nestjs/config` (`ConfigModule.forRoot`, global, cached) with a `validate` function built on
`class-validator` and `class-transformer`, as in the module's documentation. Services read typed
values through `ConfigService<EnvironmentVariables, true>` with `infer: true`. Joi as
`validationSchema`, the other approach that documentation shows, would be one more dependency next
to `class-validator`, which the request DTOs use anyway.

The validation keeps the rules of the original loader, which the documentation's example would
loosen: integers are converted only from decimal strings (`enableImplicitConversion` would accept
`1e4` and `0x10` and turn an empty string into 0), blank values count as unset, every problem is
reported at once with the variable's name, and the database URL never appears in a message.
`ConfigModule.forRoot` validates while it builds the module, so an invalid setting stops the server
before Nest starts any other module, and `main` prints only the report. Applications built
in-process (tests, the simulation) pass their settings explicitly and ignore the process
environment and `.env`, so several of them can run in one process with different settings.

### Deterministic simulation (3.3.2)

**Context.** Convergence under failures has to be shown, not argued: many clients, a network that
loses, duplicates, reorders and delays requests and breaks connections in the middle of a request,
and a property checked after the network recovers. Any failure must be reproducible from a seed and
small enough to read.

**Options.**

1. A model of the server in memory, driven by a property-testing library: fast, but it proves the
   model, not the server that ships.
2. The real `SyncClient`, the real server and Postgres, with real concurrency and real timers:
   realistic, but a failure depends on thread and network timing and cannot be replayed from a
   seed.
3. The real `SyncClient` with the production `HttpTransport`, the real NestJS application on a
   real Postgres in the same process, with the network, time and the order of events under the
   control of the test: each run is a sequence of steps generated from a seed.

**Decision: option 3**, built on the documented tools of
[fast-check](https://fast-check.dev/docs/advanced/model-based-testing/) rather than an engine of
our own. Everything except the network and the clock is the code that ships, and every source of
nondeterminism is controlled:

- **Scenarios:** fast-check model-based testing. The fault phase of a run is a list of commands
  (`fc.commands`), one per step (a user action, a delivery with a fault, a timer tick, a link
  change; see [Simulation](#simulation)), run in order by `fc.asyncModelRun`. Randomness is
  fast-check's own generator, driven by the seed; ids and fixtures (the client ids a client takes
  after giving up its own included) are derived from positions, so they are never random.
- **Shrinking:** fast-check shrinks a failing scenario (fewer commands, smaller choices) and keeps
  only reductions that still fail. The search runs `fc.check` with `endOnFailure`, so every
  generated scenario is reported once; shrinking then resumes from the failure's seed and path
  with a time limit (`skipAllAfterTimeLimit`), and the smallest failing scenario found so far is
  reported. A failure replays exactly from its seed, its path and fast-check's `replayPath`.
- **Time:** a virtual clock shared by the clients (`SyncClock`, injected into `SyncClient`) and the
  server (the `Clock` provider, replaced through `@nestjs/testing`): a standalone
  [`@sinonjs/fake-timers`](https://github.com/sinonjs/fake-timers) clock (`createClock`), which
  replaces no global, because the server, the database driver and Jest in the same process need
  real timers. Each client's clock may be skewed.
- **Order:** one step at a time; after each step the run waits until the clients have no work left
  that does not wait on the network or a timer. Requests reach the server one at a time.
- **Network:** a `fetch` implementation given to the production `HttpTransport`, so request
  serialisation, status handling and the JSON round trip are the production code paths. It hands
  requests to the server through [supertest](https://github.com/ladjs/supertest) on the
  initialised application (`app.init()`, as in the NestJS end-to-end testing guide), without
  opening a port.
- **Data:** every run starts from `TRUNCATE … RESTART IDENTITY`, so change-log versions start at 1
  and rows are stored in the same physical order (a `DELETE` would leave dead rows that autovacuum
  reclaims at unpredictable times). Rows are compared as JSON with sorted keys
  ([`safe-stable-stringify`](https://github.com/BridgeAR/safe-stable-stringify)).

**The same arguments in both environments.** Convergence also needs the client and the server to
run a mutation on the same input. The shared mutators check their id arguments as UUIDs and reject
text Postgres cannot store (NUL, or a string that is not well-formed UTF-16:
`String.prototype.isWellFormed`, with its `core-js` polyfill in the web app, since Next.js 14
supports browsers that lack it) with `BAD_ARGS`, and a long description is cut without splitting a
surrogate pair. In the original, only the server checked ids, and the client applied what the server
could only fail on (`arguments.spec.ts`, `unstorable-arguments.spec.ts`). A status change to a status
the state machine does not know is `BAD_ARGS` too, and its text is not repeated in the answer, which
the server stores (`rejections.spec.ts`). `mutate` queues and applies a
JSON round trip of the arguments, which is what the server receives, and throws a `TypeError`
without queueing anything when they cannot be serialised: the original kept the caller's object, so a
later change of it split the view from what was sent, and a `BigInt` made every push throw
(`client.spec.ts`). Not chosen: `toWellFormed`, which changes what the user typed without saying
so, and `structuredClone`, which keeps `Date`, `Map` and `BigInt` values that JSON changes or
refuses.

**Why not `fc.scheduler`.** fast-check's scheduler orders promises that the test schedules; here the
order of events is the network's (which request is delivered, with which fault, which answer goes
back) and the clients' timers, and both are explicit commands. Expressing them as commands lets
fast-check shrink them like any other step.

**Remaining limitations.** See the end of [Simulation](#simulation).

### Protocol correctness (3.3.1)

**Context.** The original server gave a change its version from a `bigserial` when the row was
inserted, not when the transaction committed. A transaction that started first and committed last
published a version below the cursor of a reader that had already passed it, and the change was
never delivered (F-25). It read the client's last mutation id outside the mutation's transaction
and without a lock, so parallel copies of one mutation were all applied (F-26). A rejected mutation
failed the whole push with 500, and the client retried it forever (F-23). The task asks for
delivery of every change in an order that does not depend on the order of commits, idempotent
application under any number of retries and parallel requests, and a rejection that does not block
the queue and tells the client why.

**Options for the order of changes.**

1. Keep the sequence and let readers stop below the oldest transaction still in progress
   (`pg_snapshot_xmin`, or a column with the writer's transaction id): writers stay parallel, but
   every pull has to work out a safe horizon, a long transaction holds back delivery for everyone,
   and the versions still have gaps.
2. A one-row counter (`log_head`) that every writing transaction increments as its last
   statement, holding the row lock until it commits: versions are assigned in commit order and
   without gaps, readers need nothing special.
3. An advisory lock around every writing transaction: the same order, but writers serialize for
   their whole duration, not only for the last statement.
4. A separate sequencer (logical decoding or an outbox read by one process) that numbers committed
   changes: correct and parallel, but another moving part and a delay between commit and delivery.

**Decision: option 2.** A transaction locks the client's row, then the entity rows it reads and
writes (by key, a ticket before its parts), and increments `log_head` in the same statement that
appends to the change log, stamps the entities and records the result, so the head is held only
from that statement to the commit. A deadlock is not possible with one lock order, and the stress
test with 16 clients on three tickets sees none. Cost, measured by `npm run test:bench`
(16 clients, 2000 one-mutation pushes, local Postgres 16): about 660 mutations/s against about
890/s for the original server (76 %), p95 latency about 49 ms against about 25 ms; 99 % of the
head's updates are HOT. The accepted threshold for this benchmark is at least 70 % of the
original throughput and a p95 of at most 50 ms on the same machine; CI runs it for correctness only,
since timings on shared runners vary too much to assert. The [Load test](#load-test) puts 80
mutations/s from 250 clients through two instances on it.

**Idempotency.** Each mutation is its own transaction. It locks the client's row (`SELECT … FOR
UPDATE`, after an `INSERT … ON CONFLICT DO NOTHING` for a new client), so parallel copies of one
mutation queue up and the second sees the first one's result. A copy that waits for the row longer
than `DB_LOCK_TIMEOUT_MS`, as copies of a large parallel burst can on a loaded machine, applies
nothing, is answered 503, and gets the outcome when it is sent again (`duplicates.spec.ts`).
`mutation_results` keeps the outcome of every mutation: a copy of an applied one is answered
`duplicate` with the version of its change, a copy of a rejected one with the same rejection while
the user can still access the sites it showed (see [3.3.4](#partial-replication-and-access-334)); a
request under another user's client id is refused with 403 before any of this (F-33). The results of applied mutations are deleted with the
log entries of their changes; rejections are kept longer (see [3.3.6](#change-log-lifecycle-336)).
Client ids are UUIDs. Push stays `READ COMMITTED`: under `REPEATABLE READ` two copies of a new
client's first mutation fail with 40001 on the `ON CONFLICT` insert.

**Rejections.** The mutator runs inside a savepoint. A `MutationRejected` rolls back to it, and the
rejection (`code`, `message`, `details`) is recorded like an application: the client's last
mutation id moves on and the mutations behind it are applied. Any other error of the mutator would
fail the same way on every retry, so it is rejected as `INTERNAL` and logged with its stack. Errors
of the moment (SQLSTATE classes 08, 40, 53, 57, and 55P03, 25P03) apply nothing and answer 503 with
`Retry-After`, on every route: the services answer their own, and the error filter maps any other,
such as a lock wait in the authentication guard (`problems.spec.ts`). A gap in the mutation ids answers 409 `MUTATION_OUT_OF_ORDER` with the id expected.
Every error answer is a problem document (RFC 9457) with a stable `code`, which the client keeps as
`syncError`. Timeouts for locks, statements and idle transactions (`DB_LOCK_TIMEOUT_MS`,
`DB_STATEMENT_TIMEOUT_MS`, `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS`) keep a stuck transaction that holds
the head from stopping every writer: they get 503 and recover when Postgres ends it.

**Requests.** `PushRequestDto` and `PullQueryDto` are checked by the global `ValidationPipe`:
decimal integers only (so `1e3` and `""` are refused), cursors and mutation ids up to 2^53 − 1 (the
integers JSON numbers carry exactly), pages of 1 to 500 changes and UUID client ids; anything else
is a 400. The original read `cursor` and `limit` with `Number(x) || 0`, so `cursor=abc` silently
resynced from the start of the log, while `cursor=1.5` or a client id with a NUL character ended in
a 500 (`request-validation.spec.ts`). `ParseIntPipe` checks no range, and
`enableImplicitConversion` turns `""` into 0. Mutator arguments are left to the shared mutators, so
one bad argument rejects its own mutation, not the batch. A mutator is looked up among the table's
own entries (`Object.hasOwn`): names such as `toString` or `__proto__` passed the original lookup and
ended in a 500; they are rejected as `UNKNOWN_MUTATOR` (`mutator-lookup.spec.ts`).

**Batch size.** The protocol fixes the largest push body (`MAX_PUSH_BODY_BYTES`, 1 MiB of UTF-8
JSON). The client splits its queue into bodies of at most 100 mutations and that many bytes, and
`mutate` refuses a single mutation that could never fit; the server's JSON limit
(`JSON_BODY_LIMIT_BYTES`) is set with `app.useBodyParser` and is never below the protocol's.
The original client counted only mutations and the server kept Express's 100 KB: ten tickets with
long descriptions were refused with 413 on every retry, and everything queued behind them waited
(`body-limit.spec.ts`, `push-batches.spec.ts`). Raising only the server's limit would not do: any
fixed limit can be exceeded by a long enough batch.

**Pull.** One `REPEATABLE READ READ ONLY` transaction reads the head, then at most `limit` changes
with versions up to the head, and the client's last mutation id, all from one snapshot. Pages are cut
by version, independently of the site filter; without more changes the cursor moves to the head.
The client drops pending mutations that the server has applied only once it has caught up
(`hasMore` false), and keeps an applied mutation in its view until it has pulled the change it made
(the version in the push answer), so nothing flickers away in between (F-30). The pull's last
mutation id alone could not do this: a client that never reaches the end of a log under constant
writes would never shorten its queue.

**Evidence.** `commit-order.spec.ts` (two real connections commit out of order; a stress test with
writers and readers checks that no reader skips a change), `duplicates.spec.ts` (parallel and
retried copies), `pull-snapshot.spec.ts`, `stuck-transactions.spec.ts`, `process-crash.spec.ts`
(the server process is killed with SIGKILL in the middle of a mutation: no trace is left, and the
mutation applies when sent again), `lock-order.spec.ts`, and the simulation.

**Remaining limitations.** Writes are serialized on the head for the last statement of each
mutation, which bounds write throughput per database. A 409 means the client lost the mutations
the server misses (a lost local queue); the client then retires its id and continues under a new one
(see [3.3.3](#offline-first-client-333)). After
`MUTATION_RESULT_RETENTION_SECONDS` a copy of a rejected mutation is still answered `rejected` with
its code, but without its reason.

### Merge semantics (3.3.5)

**Context.** `ticket.update` always wrote both the title and the description, so of two offline
edits of different fields the second sync undid the first (F-27). `ticket.delete` left the
ticket's parts live, and a part adjustment made before its author saw the deletion still applied;
`part.add` under a taken id returned early, so the push reported a part as added that the next pull
removed. Quantity adjustments and status changes were already relative to the
stored row (a delta, a `from` status), but a conflict was reported as a bare code. The task asks
that edits of different fields do not overwrite each other, that quantity changes commute, and that
a conflicting status change is rejected with an explanation the user can act on.

**Options for edits.**

1. Last writer wins for the whole row (the original behaviour): loses edits.
2. Last writer wins per field: different fields merge, but of two edits of one field one is lost
   without anybody being told.
3. A version per ticket (optimistic locking): nothing is lost, but edits of different fields
   conflict as well.
4. Per-field patch with the value the user saw (`base`): different fields merge; an edit of a field
   someone else changed since is rejected with both values.
5. Merging text (operational transform, CRDT): out of scope (task, section 9).

**Decision: option 4.** An edit carries only the fields the user changed and, for each, the value
on the user's screen (`ticketEdit()` in `sync-core`, used by the ticket page and the simulation).
The server applies it if the stored value is still that one, or already the one typed; otherwise it
rejects with `FIELD_CONFLICT` and, per field, `current` and `yours`. An edit without `base` (queued
by the original client) writes its fields, last write in server order winning. Quantity changes
are deltas, so concurrent adjustments both count in any order, as long as the quantity stays within
0 to 1000, the most a part is added with: one that would take it below zero is rejected
(`NEGATIVE_QUANTITY` with the stored quantity and the delta), one above (`QUANTITY_TOO_LARGE`, also
with the maximum). A status change names the status it starts from: `STATUS_CONFLICT` carries the
current status and the transitions it allows, `INVALID_TRANSITION` the allowed ones. A status change
that finds the ticket already where it leads (another user made the same step first) is no conflict,
as an edit to the value a field holds is none: it is applied without a write (the original
answered `STATUS_CONFLICT`, telling the second user of a conflict that left the ticket as they wanted). Neither an edit that
changes nothing nor an adjustment by zero writes anything to the log (`merge.spec.ts`). Deleting a ticket deletes its parts in
the same transaction (locked ticket first, then the parts by id), so a concurrent part edit is
rejected as `NOT_FOUND`.

**Parts and their ids.** A mutator declares the ticket whose parts it needs (`partsOf`); the server
loads and locks them through a partial expression index (`entities_part_ticket_idx`, built
`CONCURRENTLY`). Parts are matched by their ticket id as text, so ids are accepted only in lower
case, the form Postgres prints and `crypto.randomUUID()` makes. The migration stores the ids inside
existing tickets and parts in lower case, deletes the parts already orphaned and publishes both
through the change log, so clients follow. A foreign key with `ON DELETE CASCADE` would not help:
rows are never deleted (tombstones keep ids taken), and a cascade would not write the change log.
`part.add` writes through `MutatorTx.insert`: an id taken by any part, a deleted one included, is
rejected with `ID_CONFLICT`; retries are deduplicated by mutation id, so no early return is needed.

**Evidence.** `mutators.spec.ts` (the whole transition table, patches, conflicts, the cascade, a
taken part id), `client-ids.spec.ts`, `determinism.spec.ts` (adjustments commute), `merge.spec.ts`
and `delete-ticket.spec.ts` on Postgres, and the simulation's "no lost edits" property.

**Remaining limitations.** Two edits of one field always conflict, even when they could be merged
as text; the user resolves the conflict in the app, keeping one of the two values (see
[Frontend](#frontend-339), "Rejected changes").

### Change-log lifecycle (3.3.6)

**Context.** The original GC deleted change-log entries older than the retention and told nobody
(F-34): a client whose cursor was older pulled an empty page and silently missed those changes for
good, a new client pulled from 0 and never got the entities whose history was gone, and since a
change's `created_at` is its mutation's clock reading taken before the commit, deleting by age could
remove a newer version and keep an older one. Tombstones (deleted entities) were never removed. The
task asks for compaction with a safe "full reload required" signal for clients whose cursor is too
old, a snapshot instead of the history for new clients, and a modelled and tested client that was
offline longer than the retention.

**Options.**

1. Delete by age without a signal (the original behaviour): loses changes.
2. Compact to the latest change per entity (keep one row per entity in the log): the log never
   shrinks below the number of entities, deletions must be kept forever, and every reader still
   pages through all of it from 0.
3. Retention plus a floor plus a snapshot: remove a prefix of the log older than the retention,
   record the highest removed version (`log_floor`), answer cursors below it with a reset signal,
   and serve the live state as a snapshot.
4. Table partitioning of the log by range, dropping whole partitions: what PostgreSQL recommends
   for bulk deletes of old data ("far faster than a bulk operation" and no VACUUM afterwards), but
   "worthwhile only when a table would otherwise be very large", with the rule of thumb that it
   exceeds the server's memory (PostgreSQL 16, 5.11). It also needs partitions created ahead of the
   writers and makes the retention coarse.

**Decision: option 3, with batched deletes.** The GC removes the log in prefixes by version: a
batch is the next `GC_BATCH_SIZE` versions after the floor, cut before the first change younger than
the cutoff, so a later version with an earlier timestamp is never removed while an older one is
kept. One statement deletes the batch and the results of applied mutations whose versions it
covers, and raises `log_floor`, in a transaction that first locks the `log_floor` row
with `SKIP LOCKED`: a second GC (another instance, or a run that took longer than the interval)
finds it taken and stops instead of waiting or removing the same rows. `log_floor` is a row of its
own, not a column of `log_head`, so the GC never holds the row every writer updates. On shutdown the
GC stops between batches and the application waits for the batch in progress before the database
pool closes (NestJS lifecycle events).

A cursor (or snapshot watermark) ahead of the head is answered the same way, with `details.head`:
the server only hands out versions up to its head, so such a cursor means the database went back to
an older state (a restore, a replica that lagged), and the versions after the head, once given to new
changes, would be taken by the client for ones it has and skipped for good (`pull-snapshot.spec.ts`).

A pull with a cursor below the floor is answered **410 Gone** with the problem code
`RESET_REQUIRED` and `details.floor`: the history after the cursor is gone for good, which is what
RFC 9110 (15.5.11) defines 410 for; Google Calendar answers an invalidated sync token with 410
("a full wipe of the client's store and a new full sync"), and Microsoft Graph signals a required
full resynchronization the same way. 409 would also fit ("the user might be able to resolve the conflict and resubmit"), but
says less. A 410 is heuristically cacheable (RFC 9110, 15.1), so it is sent with
`Cache-Control: no-store`, as are the pull and snapshot answers.

`GET /sync/snapshot` returns live rows of the user's sites in key order `(site_id, entity, id)`,
at most 500 per page (keyset pagination through the index `entities_snapshot_idx`). The first page
fixes the **watermark**, the head of the log read in the same `REPEATABLE READ` transaction; every
next page passes it with the key of the previous page's last row, and after the last page the
client pulls the log from the watermark.

*Why snapshot plus tail converges, whatever is written meanwhile.* Pages are separate requests, so
each shows its rows as they are when it is read, not as of the watermark W. A row that does not
change after W reads the same in every page. Every change after W is in the log after W, in commit
order and without gaps (decision record 3.3.1), so pulling from W ends every changed row at its
last change: a row edited before or after its page, created behind the page cursor, deleted before
its page, or moved to another site (a deletion in the old site's log, see
[3.3.4](#partial-replication-and-access-334)) is put right by the log. Rows of a
page may already hold changes after W, which the log then replays; the client applies the snapshot
and the log to a separate map and only then makes it its state, so a value replayed from the log
over a newer one from a page never shows. The log after W must still exist when the client pulls
it, that is W must not fall below the floor, which brings the next choice.

*No lease on the watermark.* The floor only passes changes older than the retention, and every
change after W committed after the snapshot started, so the floor reaches W only once the snapshot
is older than the retention, less the longest transaction (bounded by `DB_STATEMENT_TIMEOUT_MS`) and
the clock difference of the server instances. A snapshot that slow is answered 410 and starts over;
one that finishes within the retention never is, so a slow client cannot be reset again and again.
The retention is therefore at least an hour. A lease table (as the NestJS locks documentation
describes for leases) would give the same guarantee with a write on every page of a `GET` and a way
for a client to hold the log back forever by renewing it; it is needed only for compaction by size,
which the task does not ask for.

*The client* (`SyncClient`) without a stored state, or answered `RESET_REQUIRED`, shows the status
`loading` and reads the snapshot and the tail. Its queue is kept: mutations whose effect the new
state has (applied up to the cursor, or handled according to the last page's `lastMutationId`, which
comes from the same database snapshot as the page) leave the queue, the others are replayed on top
of the new state, and rejections stay listed. An interrupted snapshot leaves the previous state in
place and starts over at the next sync; after three resets in one sync the client waits for its
next retry.

*Tombstones and results.* Tombstones (key, site and version, no data) are kept for good, so a deleted
id is never taken again: otherwise an offline client's queued `ticket.delete` of the old ticket would
delete a new ticket created under the same id. Results of applied mutations go
with their log entries too (their `version` would point into the collected log). Rejections, and
mutations that changed nothing, have no version; they are kept whole for `MUTATION_RESULT_RETENTION_SECONDS`
(by default twice the log retention and at least 14 days, never less than the log retention), so a client reset after a week offline
still learns why its queued mutations were rejected. After that the result of a mutation that changed
nothing is deleted, and a rejection loses its reason (message, details, sites) but keeps its status and
code for good: a copy that arrives however late is answered `rejected` with the code and
`EXPIRED_REJECTION_MESSAGE`, and the user sees that the change was refused, not that it went
through. Like tombstones, kept rejections grow with what users do (a few dozen bytes each);
partitioning `mutation_results` by age is the way once that matters.

**Consequences.** The log and the results of applied mutations are bounded by the retention;
tombstones and the codes of rejections are kept for good. New clients
read the live state, not the history. A client away longer than the retention reloads and keeps
its queue. Costs: a reset client downloads its whole state again; the snapshot must finish within
the retention; a tombstone stays for every deletion, and a code for every rejection.

**NFRs, measured** (`npm run test:bench`, 16 clients, local Postgres 16, see [Indexes](#indexes) for
the queries): one GC batch of 5000 versions takes about 10 ms; collecting a backlog of 200 000
entries took about 0.4 s while the clients pushed. Push p95 rose from about 49 ms to 51–55 ms and
p99 from about 70 ms to 80–100 ms during that collection; batches of 1000 or 2000 did not change it,
since the GC and the writers share one database. In steady state the GC runs hourly and removes an
hour of changes.

**Evidence.** `log-compaction.spec.ts` (F-34), `snapshot.spec.ts` (pages, access, validation, 410,
convergence with rows changed between pages and with four writers and four readers at once),
`gc-concurrency.spec.ts` (a second instance collecting as fast as it can while writers push and
readers pull or reset, two collectors at once, the collector's session killed in the middle of a
batch, shutdown in the middle of a run, a slow snapshot), `process-crash.spec.ts` (the server process
killed with SIGKILL, or frozen with SIGSTOP until Postgres ends its idle transaction, in the middle
of a batch), `log-retention.spec.ts` (tombstones and results), unit tests of `GcService`,
`SnapshotService`, `PullService` and of the client's reset and rebase (`snapshot.spec.ts` in
`sync-core`), and the simulation's `compact` and `away` steps.

**Remaining limitations.** Partitioning (option 4) is the documented way once the log outgrows the
database server's memory. When the original server is replaced, its instances must be stopped before
the migrations run: its GC deletes by age without raising the floor. Reverting the migration removes
the floor, so a revert needs every client to reload.

### Offline-first client (3.3.3)

**Context.** The original client kept the server's rows and its cursor in `localStorage` and its
queue in memory (F-10), allocated mutation ids in memory, so two tabs used the same ones (F-11),
ignored a refused write, had no request timeout, retried every 5 s, and its web app never closed it
(F-37). Every user of a browser shared that stored state and one client id. The task asks for a
queue that survives reloads, tabs that do not break each other's queue, reconnection with
exponential backoff and jitter, and a status that tells synced, pending, offline and rejected apart.

**Structure.** `SyncClient` (`packages/sync-core/src/client.ts`) keeps the queue, push and pull and
coordinates the rest, each in a module of its own: `StreamSupervisor` (the notification stream, its
watchdog and reconnection), `snapshot-loader` (reading a snapshot and its log tail into a separate
map), `client-id-recovery` (retiring an id after a 409, or replacing one another user owns),
`RejectionBook` (the kept rejections, and withholding their reasons when a site is lost) and
`replication` (what pages do to the rows of the replicated sites). `view()` is computed again only
once the rows or the queue changed.

**Storage.** IndexedDB through `idb`, one database per user (named after a SHA-256 of the token),
four stores: `meta` (client id, cursor, the sites its rows cover, last and next mutation ids, an
update refusal, a client id being retired), `base` (the server's rows), `pending` (the queue, keyed by a generated position) and
`rejections`. Every change of the state is one transaction that awaits only its own requests (a
transaction commits once it has no pending request: MDN, `idb` "Transaction lifetime") and aborts on
any failure; queue writes use `durability: 'strict'`, pull pages and snapshots, which the server can
send again, `relaxed`. A mutation gets its id in the transaction that queues it and is shown only
once stored: what the user sees survives a reload. A pull page is stored as what each row ends as in
the log's order: a row created or edited and then deleted in one page is deleted, and both storages
refuse a change that puts and deletes one row, whose result would depend on the order they apply it
in.
`MemoryStorage` implements the same interface for tests and the simulation.

A write the storage refuses (a full quota) rejects: the client reports `STORAGE` with the status
`error`, a mutation it cannot store is not shown and its `mutate` rejects, and a transaction is
aborted on any failure, one thrown synchronously too, which IndexedDB would otherwise commit around
(`storage-errors.spec.ts`). The original caught the error and showed "synced" while nothing would
survive a reload.

**Users of one browser.** With one database per user, a user who signs in after another neither sees
the other's rows, which may belong to sites they have no access to, nor pushes under the other's
client id. The name does not contain the token, and a first sign-in works offline (a user id from
`/me` would need the network); a sign-in renewed with a replaced token keeps the database it had
(see *Signing in again* below). Signing out, confirmed when changes are not synced, removes the token
and deletes every FieldSync database; a start with nobody signed in deletes any left behind, and
other tabs close on the deletion and show the sign-in form (e2e `user-switch.spec.ts`). Keeping a
signed-out user's database would leave their data in the browser. What is not synced is counted in
the stored queue (`unsyncedCount`, without what the server already applied), so a change another
tab stored but has not announced yet is asked about too; rejections the user has not dismissed are
discarded with the rest. Every change is queued holding a Web Lock of its database shared
(`queueLockName`), and signing out holds it exclusive from its last count until the deletion is
through, so no tab queues a change that is deleted uncounted: one queued while the question was open
asks it again with the new count. There is one session per browser, since signing out deletes every
user's database: a tab that shows the sign-in form takes up a session another tab signed in (the
`storage` event), and a sign-in sent meanwhile takes up that session instead of replacing it. A tab that learns of a sign-out late (suspended, or busy) may do so after
the user signed in again: it takes up the session stored by then instead of signing out, and a
deletion first checks, right before it starts, that nobody is signed in. Tabs see each other's
`localStorage` writes asynchronously, so every sign-in stores an id of its own next to the token
(`BrowserSession`): a tab that still reads the session it was told is signed out takes that for a
late read, not for the same user signing in again, and signs out too. A signed-in tab follows the
stored session as well (the `storage` event): once nobody is signed in, or a sign-in since uses
another database, it leaves its session at once instead of waiting for the deletion to close its
database. A tab that read the session but opens its database only after the deletion (busy in
between) would create that database anew: it checks the stored session once the database is open,
starts no client in it, deletes it and leaves. A tab that took up another user's session deletes the
database of the session it left as well, in case it filled one created anew before it was told
(component tests, e2e "a tab that opens the database only after another tab signed out keeps
nothing of the user").

| Point a page can close at | What the client does after the reload |
|---|---|
| before a mutation's transaction commits | the mutation is not queued and was never shown |
| after it, before the push | the queue sends it |
| push sent, no answer (or answer not stored yet) | it sends it again; the server answers `duplicate` with the version |
| a pull page received, not stored | it pulls the page again (same cursor) |
| in the middle of a snapshot | the previous state, or no cursor: a new snapshot; the queue is kept |
| between creating the database and removing the original `localStorage` entries | the database is marked; the next start removes them |
| after a 409, before the old id is retired | the intent is stored; the next sync retires it first |
| after signing out, before the database is deleted | nobody is signed in: the start deletes every FieldSync database |

**Tabs.** The tab that holds a Web Lock named after the user's database leads: it
pushes, pulls and keeps the stream open; the browser releases the lock when the tab closes or
crashes and grants it to the next tab in line (checked in Chromium by crashing the leading tab's
renderer). The others queue their mutations in the database and are told through a
BroadcastChannel to read what the leader stored; a tab that queues a mutation, the leader too, tells
the others at once, so they show it and count it as pending while nothing is synced (offline, a
`Retry-After`, an expired token). Messages carry no data and no token and are checked as untrusted
input. The leader reads the queue as stored right before each push, in the
same step as it takes the batch, so a mutation another tab queued meanwhile never leaves a gap. A
read of the queue under way while the tab itself stores a change of the queue or the rejections (a
mutation, an answer or a dismissal, what its own sync stores, a restart under a new client id) is
read again: it may have started before that write, and taking it would hide a queued mutation, which
would then wait unsent, show an applied one as pending, or hide or bring back a rejection.

A tab that can no longer sync gives up the lead, or its place in line, once the next tab can read
the reason: it was told to update, or the queue holds a format newer than its own; and the web app
disposes the client of a tab whose database was closed for a newer app or by the browser. Kept, the
lead would leave the tab of the updated app a follower that sends nothing, and with a newer format
in the queue the old leader would sync without pause (`leadership.spec.ts`, e2e "lets the tab of a
newer local schema sync while the replaced tab is still open").

**Network.** A request is aborted after 30 s (on the client's clock, so tests and the simulation
control it; `AbortSignal.timeout()` would run on real time) and on `dispose()`, and fails as
`TIMEOUT`. Without a limit one request that never answered stopped syncing until a reload, since a
running sync is not started twice (`client.spec.ts`, the simulation's `hang` fault). Retries use
exponential backoff with full jitter (a random delay below a ceiling that starts at 1 s and doubles
up to 60 s; AWS Architecture Blog, "Exponential Backoff And Jitter"), never sooner than a
`Retry-After` (which the server exposes to the web app's origin), reset after a success; the web app
syncs at once on the browser's `online` event. Until the time a `Retry-After` named, no sync starts,
whatever asks for one (a change, a poke, `online`); the retry then sends everything that waited
(`retry-after.spec.ts`). The notification stream is read over `fetch` with
`eventsource-parser`, so it carries the bearer token and the protocol version in headers like every
other request (the browser's `EventSource` can send neither): on `ready` and on every `poke` the
client syncs, a stream silent for three heartbeat intervals is reopened, every reopening waits a
backoff delay. A stream the server refuses with 429 (the user has `STREAMS_PER_USER` open) brings no
poke, so every attempt to reopen it pulls, until one opens (`stream.spec.ts`). A stream the server cannot open ends without an error event, which would carry the
error's text to the client, and the server logs why. A sync asked for while one runs makes one more
run after it, unless that one failed (the retry timer runs the next), and resolves when it ends;
in the original, the poke of a change committed after the running sync's pull was dropped (`pokes.spec.ts`).
A pull stops at the head of its first page, and a snapshot is installed once its tail reaches the
highest head of its pages (each page says the head it was read at): under writes faster than a page
per request, neither waits for a page without more changes, which never comes. For the same reason a
handled mutation that waits for its change leaves the queue once the cursor reaches the head of a
read made after the server handled it (`termination.spec.ts`).

**Shutdown.** The server ends every open stream (`onModuleDestroy`, F-35), then stops its HTTP
server with `stoppable` before Nest closes it and the database pool: no new connections, every
request in progress is answered, and each connection is closed once nothing on it waits for an answer
(`stream.spec.ts` holds a push back on its client row while the application closes, with and without
an open stream: it is answered 201 and applied once, and the application closes although its client
goes on using the connection; `http-shutdown.service.spec.ts`). `server.close()`, which Nest calls,
closes only the connections idle at that moment: one that was busy then and was kept alive was served
for as long as its client used it (the built server was still running 15 s after `SIGTERM`), and held
the process for the 5 s keep-alive timeout otherwise. Alternatives: Nest's `forceCloseConnections`
destroys connections with requests in progress; `http-terminator` does so after a grace period (1 s
by default) and brings four dependencies; setting `Connection: close` on the remaining responses is
code of our own. `stoppable` sends no such header (RFC 9112, 9.6, says a server SHOULD when it
intends to close), so a request a client puts into a connection being closed fails on its side and
is sent again (however many copies arrive, a push is applied once). It
is used without a grace period: a request that never ends (a body that never arrives) holds the
process until the process manager kills it (Docker: after 10 s by default).

**Status.** `indicator`: `synced`, `pending`, `offline`, `rejected` (until the user dismisses the
rejections), plus `loading`, `error` (the storage refuses writes), `update-required` and
`unauthorized`. A 401, or a 403 other than `CLIENT_FORBIDDEN`, is no network failure: the client
shows `unauthorized`, keeps its queue, makes no request of its own (no retry timer, no stream
reconnection) until a sync the user starts is accepted, and the web app asks to sign in again:
showing `offline` and retrying would wait for ever on a token that cannot sync (`credentials.spec.ts`,
e2e "says the token is not accepted, instead of offline").

*Signing in again.* An administrator who replaces a user's token must not cost the user what they
queued offline, and signing out would delete it. So the status line offers to sign in again with the
new token: the app asks `/me` with it and takes it only if it signs in the user whose profile the open
database keeps (a token of another user, or a database that never learned its user, is refused with
the reason; the other user signs in after signing out). The session is then renewed with the new
token and the name of the database it keeps (`BrowserSession.renew`, `fs_database`); every tab of
the session reopens that database with the new token and sends the queue (component tests,
e2e "says the token is not accepted"); what was typed into a form of an open page and not saved yet
is lost then, while everything saved stays queued (see [Limitations](#limitations--what-wed-do-differently)).
A token that no request header can carry (a letter typed in another keyboard layout) is refused on the
sign-in form, saying why: `fetch` refuses such a header as if the network failed, which would show
`offline` for good. A fresh sign-in uses the database named after its token. The pages get
the client once it has loaded the stored state, so signing out can ask the queue; a change
the browser refuses to store goes back into its form, to be saved again (e2e
`offline-client.spec.ts`).

**Recovery from a 409.** A 409 `MUTATION_OUT_OF_ORDER` means the server misses mutations of this
client id that the client no longer has. Renumbering them under the same id could let a late copy of
an old request apply one twice, so the client gives the id up: it stores the intent, retires the id
on the server (`DELETE /sync/clients/:clientId`, owner only; from then on the id applies nothing new,
410 `CLIENT_RETIRED`, while copies of handled mutations still get their results), sends the
mutations up to the last id the server handled under the old id again under that id to learn their
outcome (a rejection there reaches the user's list), and continues under a new id, the others
renumbered from 1. A copy of an applied mutation whose result
has expired (`MUTATION_RESULT_RETENTION_SECONDS`) is answered `duplicate` and waits for a pull; a
rejected one is answered `rejected` with its code however late
(`versioning.spec.ts`, `client-retirement.spec.ts` on Postgres).

*Deliberately not hardened.* The last id `DELETE` answers is final only while every instance that
accepts pushes knows retired ids: an instance of the original server would still apply a late copy of
an old request under the retired id, and the client would send that mutation again under the new
one. Replacing the original server therefore stops its instances first (see
[3.3.6](#change-log-lifecycle-336)). A database trigger refusing to raise a retired id's last mutation
id would hold for any server, but costs a migration and its tests for a case only that replacement
can produce.

**Options considered.** `localStorage` (synchronous, small, no transactions); a client id per tab
(a closed tab's queue is stranded); a SharedWorker owning the queue (missing on Safari before 16 and
Chrome for Android); the `eventsource` package for the stream (it schedules its own reconnect timer
outside the client's clock after every error, which a closed stream cannot cancel).

**NFRs.** No mutation that `mutate` resolved for is lost (RPO 0 for the queue on `strict`
durability); one request at a time per user, whatever the number of tabs.

**Evidence.** Unit tests (`idb-storage.spec.ts` on fake-indexeddb, `tabs.spec.ts` with a property
test over any order of mutations, syncs and tabs closing, `stream.spec.ts`, `backoff.spec.ts`,
`termination.spec.ts`, `versioning.spec.ts`, `dispose.spec.ts`), e2e in Chromium
(`offline-client.spec.ts`, `user-switch.spec.ts`) and the simulation's `reload`, `tab`, `poke` and
`drop-stream` steps.

**Remaining limitations.** Web Locks, BroadcastChannel and IndexedDB are required (all current
browsers, secure contexts only); in some private modes IndexedDB is unavailable and the app says it
cannot work offline. The app asks for persistent storage (`navigator.storage.persist()`); a browser that refuses it may
evict the database under storage pressure (best effort, MDN "Storage quotas and eviction criteria"). A poke reaches
a client whichever server instance applied the change, through Postgres `LISTEN/NOTIFY` (see
[Architecture & data flow](#architecture--data-flow)); an instance that lost its listening connection
pokes all of its streams once it listens again, and is not ready meanwhile. Signing out with unsynced
changes discards them after a confirmation.

*Deliberately not hardened.* The check that nobody signed in and the start of the deletion are not
one step across tabs: a sign-in in another tab within the few milliseconds between them would lose
that session's database, and that tab would show the sign-in form while its token stays stored. Closing that gap takes a lock shared by signing in and deleting, and the
gap needs a tab that learns of a sign-out late and a sign-in that lands at that moment; the check
already covers a tab that wakes up any time after the sign-in.

### Schema evolution (3.3.7)

**Context.** Clients update later than the server, and an app update must not lose the queue of a
client that was offline. The task asks for a clear "update required" answer to an outdated client
and a local database that migrates without losing its queue.

**Protocol.** Every request carries `FieldSync-Protocol: <integer>`; the server accepts a range
(`SUPPORTED_PROTOCOL`, currently version 2 only) and checks it before authentication, on every sync route and the
stream. A client without the header (every client before versioning) or below the range gets **400**
`CLIENT_UPDATE_REQUIRED` with `details: { min, max }`; one above the range (updated before the
server, during a rolling update) gets 503 `SERVER_UPDATE_REQUIRED` with `Retry-After`. Not 426: RFC
9110 (15.5.22) requires a 426 to name, in an `Upgrade` header, a protocol to switch to on the same
connection (7.8), which an API version is not; the problem code carries the meaning. A client told
to update (by a request or by the stream, which may be all an idle client makes) stores it, makes no
more requests, gives up the lead among the tabs and shows `update-required`; its queue waits for the
updated app, which clears the refusal.

**Local schema.** IndexedDB versions with one upgrade step per version in the upgrade transaction
(an interrupted upgrade leaves the old version). Step 0 → 1 creates the stores and takes nothing of
the original client's `localStorage`: its keys were shared by every user of the browser, so neither
its rows nor its client id can be attributed to the one signing in (an id of another user is refused
with 403), and it kept no queue, so nothing is lost; the client starts under a new id with a snapshot,
and the original keys are removed once the upgrade committed. Step 1 → 2 adds the sites the rows
cover and clears the cursor, since which sites a state stored without them covers is not known: the
client reloads a snapshot, and the queue is kept. A tab that holds the
database open when another tab opens a newer version closes it at once (`versionchange`) and asks
for a reload, so the upgrade is never kept waiting by this app's handler. A connection that does not
close on `versionchange` blocks the open of the newer version: meanwhile the app says to close the
other tab, and it goes on once that tab is closed. The browser reports this (`blocked`) only for an
open that raises the version, so it applies from the second local schema on, and only to the open
first in line: the opens of other tabs wait behind it without an event. The blocked open therefore
says so on a `BroadcastChannel` of the database and answers opens that start later, so every
waiting tab shows the notice. An app older than the schema on the device (a page loaded
before an update, or a cached copy) cannot open it (`VersionError`): it leaves the database as it is
and asks to reload for the current version, which finds its queue intact (`LocalSchemaTooNew`, e2e
"says that an update is needed when the app loaded is older than the data on the device").

**Queued mutations.** Each carries the format version of its arguments; a queue written by a newer
app is kept and not sent (the tab says it needs the update, whether it finds such a mutation when it
starts or while it runs, and hands over to a tab that can send it). The arguments of the first
versioned format are what the server accepts (an edit without `base` is a last-writer-wins edit), so
no upgrader is needed yet.

**Options considered.** URI versions (`/v1/sync/...`, the usual default for HTTP APIs and a mode of
Nest's `enableVersioning`): routes per version, no range, and Nest answers an unknown version with
404, not "update required". No versions: an outdated client retries forever.

**Evidence.** `protocol-version.spec.ts` (every route and the stream, below, above, malformed,
health not checked, `Retry-After` readable across origins), `versioning.spec.ts`,
`leadership.spec.ts`, `idb-storage.spec.ts` (import, interrupted import, `versionchange`,
`blocked`, told to every open waiting behind it, upgrade 1 → 2), e2e "takes nothing of the original client in localStorage, its id
included, and removes it" and "asks to
close the tab that keeps an older local schema open, and goes on once it is closed" (in Chromium: a
connection without a `versionchange` handler, and two tabs that act as the next release because the
test raises the version they ask for by one, both with the notice; the queued change survives the
upgrade and is sent once).

**With the service worker.** The worker can serve a page of an older build than the data on the
device (the user has not reloaded since an update): that page says that a newer version stored the
data, and its Reload button takes the new version, installed and waiting by then, or looks for it
first (see [Frontend](#frontend-339)). The queue is not touched on the way.

**Remaining limitations.** The original client, which sends no version, cannot understand the
answer: it shows offline and retries; only a reload with the new app helps.

### Partial replication and access (3.3.4)

**Context.** The original server filtered a pull by the user's sites only from cursor 0 (F-07),
checked a write against the `siteId` the client named instead of the row it changed (F-08), took any
client id with any token (F-33) and also accepted the token in the stream's URL (F-41). Access could
not be revoked from a client, and a ticket could not change sites. The task asks that a client get
only the data of the sites it can access, on every path; that a revoked site and a moved ticket be
removed from the client by deletions it receives; and that write access be decided by the stored
state.

**Requirements.**

| Requirement | Target | How it is checked |
|---|---|---|
| No answer carries data of a site the user cannot access when it is answered | every path: pull, snapshot, push answers and their details, `/me`, stream | `access-matrix.spec.ts`, `foreign-writes.property.spec.ts`; the simulation checks every pull and snapshot answer against access at that moment |
| A revoked site leaves the client | at the client's next pull page; an open stream pokes within one `STREAM_HEARTBEAT_MS` (default 15 s) | `pull-access.spec.ts`, `stream-access.spec.ts`, `sites.spec.ts`, e2e `site-access.spec.ts` |
| A granted site arrives whole | at the next sync, through a snapshot of that site | `sites.spec.ts`, e2e, simulation `access` |
| Reads stay read-only | no write in a GET | design (no per-client server state) |
| Cost of checking open streams | two queries per stream and heartbeat (the token, then the sites): 2000 streams at 15 s are about 270 queries per second | `stream.service.ts` |
| Several instances | access is read from the database on every request and heartbeat | design; `two-instances.spec.ts` for pokes |

**Where access is decided.** One injectable `AccessService` gives the sites of a user (an admin:
every site; a technician: exactly the assigned ones, none without assignments) through the caller's
own connection or transaction, so the answer comes from the same database snapshot as the data it
filters, and a change of access lands before or after a request, never in the middle.

| Path | Check |
|---|---|
| Pull | sites read in the page's `REPEATABLE READ` snapshot; every change filtered by site on every page (F-07); the page lists `sites` |
| Snapshot | the same for every page; `?sites=` (a client loading sites it was granted) is intersected with access, so a client that names other sites only gets less |
| Push | checked in the mutation's transaction, below every mutator (`BufferedTx`, F-08): a stored row of a site the user cannot access reads as missing, so the mutator answers exactly as for a row that does not exist (`NOT_FOUND`, no details); a write to a site the user cannot access, a new ticket or a move's target, is `FORBIDDEN`, with the same message for a site that does not exist; the `siteId` the client names is ignored. A mutator can only change rows it has read, so it cannot write past the check |
| Stream | the sites of the user when it opens; at every heartbeat the token and the sites are read again: a token that no longer signs the user in ends the stream, a change of sites sends a poke, and pokes go out for the sites last checked only |
| `/me` | the sites from `AccessService` (`MeResponseDto`) |
| Copies of handled mutations | a rejection's message and details can show the data of the rows the mutator saw (a field's current value, a status, a quantity); their sites are stored with it (`mutation_results.sites`), and a copy (a retry, or the outcomes a client collects after a 409) gets them only while the user can access every one of these sites, read in the copy's transaction. Otherwise it gets the code alone, with a message saying the reason is not shown: the code is the outcome of the user's own mutation, which stays final |
| Client ids | a client id belongs to the user who used it first: push (an empty batch too), pull and retire under another user's id are answered 403 `CLIENT_FORBIDDEN` and logged as a security event, without the token (F-33) |

A row of another site and a row that does not exist get the same answer, so the codes and details of
rejections cannot be used to read another site's tickets (the original `STATUS_CONFLICT` told their
status). One exception is kept on purpose: creating a row under an id that is taken is `ID_CONFLICT`
whoever holds it. Ids are random UUIDs chosen by the client, the answer carries no data, and without
it a client-chosen id could overwrite another site's row.

The check is in the transaction, not in a route guard: a guard sees the request, not the rows a
mutator reads and writes, and the task asks for the stored state (the guard stays for
authentication, see [Request pipeline](#request-pipeline)).

**How a client learns of a revocation or a grant: options.**

1. *Stateless (chosen).* Every pull page and snapshot page lists the sites the user can access, read
   in the same snapshot as the page. The client keeps the sites its rows cover (`meta.sites`) and
   derives what to drop (held, not listed) and what to load (listed, not held). Nothing is stored on
   the server, a GET stays a read, and it works the same for a client that was offline when access
   changed, for several tabs and for several instances; revoking and granting again between two
   pulls loses nothing, since the log is not filtered by the time of the grant. Cost: the list in
   every answer (an admin of 1000 sites: about 37 KB per page).
2. *A `client_sites` table:* the server stores which sites each client has seen and sends
   `purgeSites`/`addedSites`. Every pull writes, the table grows with every client id, and the
   server's record can disagree with the client's storage (a reload before a page is stored, two
   tabs), and then a purge is lost.
3. *An event on the stream only:* the stream is a hint, and a client offline at the time would
   never learn.

**On the client.** A pull page is stored in one transaction with what it drops: first every row of
a site the page does not list, then the page's changes in the log's order, folded into one map of
key → row or deletion, so a ticket moved out of a revoked site into a site the user keeps ends in the
new site (the storage order lesson of [3.3.3](#offline-first-client-333)). A granted site is loaded
with `GET /sync/snapshot?sites=…` into a separate map; changes of that site in pulls meanwhile go
there too, and it joins the state, with `meta.sites`, in one transaction once the cursor reaches the
highest head of its pages (the same argument as in [3.3.6](#change-log-lifecycle-336)). More granted
sites than one request may name (`MAX_SNAPSHOT_SITES`, 100) reload the whole state. A kept
rejection that concerns a revoked site (an argument names the site, or a row of it) loses the
server's message and details, which may show that site's rows (a field conflict names the current
title), in the same transaction as the page: it keeps its code, with the message the server gives
copies of it (`WITHHELD_REJECTION_MESSAGE`), and one another tab dismissed meanwhile stays removed.

| Point a page can close at | After the reload |
|---|---|
| a page that drops a site received, not stored | the page is pulled again and drops it again |
| in the middle of loading a granted site | the site is not in `meta.sites`: the next sync loads it again |
| after the granted site was installed | it is part of the state |
| during the local schema upgrade 1 → 2 | the old version stays; the upgrade runs again |

Mutations queued for a site whose access was revoked stay in the queue and are sent: the server
decides (`NOT_FOUND` for rows that now read as missing, `FORBIDDEN` for a create or a move into the
site), the queue is not blocked, and the user sees them as rejections. The alternative, dropping them
on the client when the site is purged, would make the client guess which rows a mutation touches
(`part.adjust` names only the part) and could drop what the server would accept after access came
back.

**Moving a ticket.** `ticket.move { id, siteId, toSiteId }` moves a ticket and all its parts in one
mutation; a part left behind would stay visible to the old site and out of reach of the new one. The
user needs access to both sites, by the rule above, without code in the mutator. Any write that
changes a row's site is logged as a deletion in the old site and a write in the new one, so clients
of the old site delete it and clients of the new one get it. The move locks the ticket, then its
parts, like `ticket.delete`, so a part added or adjusted meanwhile moves too (`move-ticket.spec.ts`).
The row's `version` is the highest of its log entries: `UPDATE … FROM` with two log entries for one
row takes either (PostgreSQL, UPDATE, Notes).

**Protocol.** Lists of sites in pull and snapshot answers, `?sites=`, `ticket.move`,
`CLIENT_FORBIDDEN` and `TOO_MANY_REQUESTS` are part of protocol version 2, the only one the server
accepts: a client that ignored the lists would keep the rows of revoked sites. Any other version is
told to update, and its queue waits ([3.3.7](#schema-evolution-337)).

**Consequences and limitations.** An open stream learns of a revocation within a heartbeat; until
then it may poke for a revoked site, but pokes carry no data and the pull that follows is filtered.
Changing a user's role or token takes effect on the next request, on the next mutation of a push
being applied (each reads the role and the token in its own transaction; a replaced token stops the
batch with 401, `access-mid-push.spec.ts`) and, for an open stream, at the next heartbeat. The list of sites is sent with every page. Rate limits and the stream limit count
per instance ([Rate limiting](#rate-limiting)).

**Evidence.** `access-matrix.spec.ts` (every path for an admin, a technician of one and of two
sites, one without sites, a revoked one, and invalid, missing and URL tokens, against an
accessible, a foreign and a missing site), `foreign-writes.property.spec.ts` (every mutator with rows
and sites of another site in every argument: no write outside the user's site, and the same answer
as for missing rows), `write-access.spec.ts` (also copies of a rejection after access changed),
`pull-access.spec.ts`, `stream-access.spec.ts`,
`move-ticket.spec.ts`, `client-ownership.spec.ts`, `secrets-in-logs.spec.ts`, `access-mid-push.spec.ts`; in `sync-core`
`sites.spec.ts`, `storage-contract.spec.ts` and `idb-storage.spec.ts` (upgrade 1 → 2); the
simulation profile `access`; e2e `site-access.spec.ts`.

### Authentication of the event stream

**Context.** The browser's `EventSource` cannot send headers, so the original web app put the token
in the stream's URL, and the server accepted `?token=` on the stream route (F-41). A URL ends up
in the browser's history, in the access logs of every proxy on the way and in `Referer` headers.

**Options.** (1) The `Authorization` header, with the stream read through `fetch` (chosen). (2) The
token in the URL, as the original did.
(3) A cookie: the API would need credentialed CORS and protection against cross-site requests, for
one route. (4) A short-lived ticket from a `POST` for the stream's URL: one more endpoint and state
on the server for what a header already does.

**Decision.** Every route, the stream included, reads the token from the header only. An open
stream checks the token and the sites again at every heartbeat and ends once the token no longer
signs the user in; a user has at most `STREAMS_PER_USER` streams per instance (429 before the
stream opens), since each holds a connection and a timer. No log line carries a token
(`secrets-in-logs.spec.ts`: refusals, the stream, a failed query on the authentication path, start-up
with demo users). OWASP REST Security Cheat Sheet: keys do not belong in URLs.

### Rate limiting

`@nestjs/throttler` 6.8.0 (the version for NestJS 10, NestJS "Rate limiting"), its guard registered
twice: before authentication only the per-address limit applies (`THROTTLE_IP_PER_MINUTE`), so
requests with guessed tokens cannot make the server look tokens up as fast as they arrive; after it,
per user and group of routes (writes, reads, stream connections), a one-second burst and a one-minute
window. RFC 6585 leaves the key to the server; the user is the natural one, and the address only
where no user is known. Each limit has one count per user and group, shared by every route of the
group (the library's own key names the route, which would give each of pull, snapshot and `/me` the
whole read limit), and one count per address over every route, once per request (a public route
such as `/health` passes both registrations of the guard without a user). A request over a limit gets 429 with a problem document and the standard
`Retry-After`, which the client already treats as the lower bound of its backoff; the library would
send `Retry-After-<limit name>` for named limits, which no client reads, so the guard answers itself.

The counts live in each instance's memory. The documentation recommends a shared storage (Redis)
for several instances, which the task rules out, so with N instances behind a balancer a user gets
up to N times the limits. The number of open streams is counted by the stream service, since the
library counts requests, not connections that stay open.

### Token storage

Tokens are kept as SHA-256 hashes (`users.token_hash`, unique), looked up by the hash. OWASP Password
Storage asks for slow, salted hashes for passwords because passwords can be guessed; a token is a
random value of at least 128 bits, which no number of guesses finds, so a slow hash adds cost (about
100 ms of CPU on every request for bcrypt) and nothing else, and a salt would rule out the lookup by
index. Alternatives: an HMAC with a server secret (protects weak tokens such as the demo ones if only
the database leaks, but is one more secret to keep and rotate), or Argon2id with a `<id>.<secret>`
token format. Tokens must come from a cryptographic random generator with at least 128 bits; the demo
tokens are short and well known, which is why `SEED_DEMO` is for development only and logs a warning.
The migration hashes the existing tokens in place; reverting it cannot restore them, so every user
then needs a new token.

### Frontend (3.3.9)

**Context.** The original web app had a server-rendered page per ticket (`/tickets/[id]`), no
service worker, a site field that took a UUID, the reason of a rejection as a line of text and no
loading, empty or error states; it opened only online.

**Layout.** Next.js leaves the organization of a project's files to it ("Project Organization and
File Colocation"); this app keeps routes and their special files (`layout`, `page`, `loading`,
`error`) in `app/` and its route folders, and everything else in private folders, which routing
ignores: `app/_components` (the screens and controls of the pages), `app/_lib` (contexts, hooks,
the rejection texts) and `app/_session` (the session of the tab: signing in, out and in again,
opening the user's database and client, and the screens shown without them); the ticket card,
used by the ticket route only, is in `app/ticket/_components`. `app/sw.ts` is the service worker's
source, which the build names (`next.config.mjs`).

**Delivery: options.** (1) A static export of the Next.js app (`output: 'export'`), served as files
(chosen). (2) The Next.js server (`next start`, the standalone output). Every page reads its data in
the browser (IndexedDB, then the API), so nothing needs a server: with the export the web image is
nginx and files, and no Next.js server code runs, so none of the flaws of Next.js 14's server can be
reached (see [Limitations](#limitations--what-wed-do-differently)). The ticket page is one page for
every ticket, `/ticket?id=…` (a static export has no dynamic route without `generateStaticParams`,
Next.js "Static Exports"), which also opens a ticket created offline; old `/tickets/<id>` links are
redirected by nginx, and offline by the service worker. The image serves the export with OWASP's security headers and a
Content-Security-Policy that allows the build's inline scripts by hash only
(`apps/web/scripts/csp-script-hashes.mjs`) and styles from the app's own stylesheets only
(`style-src 'self'`), `no-cache` for pages and the service worker, and
`immutable` for the hashed scripts.

**Offline shell.** A service worker built with Serwist (`@serwist/next` 9) precaches the pages
(`/`, `/ticket`, `/404`), the payloads Next.js fetches between them, the app icon and the hashed
scripts, stylesheets and font files of the build, nothing else: no route caches responses at run time, so no answer of the API, and no data of
any site, is kept outside the user's IndexedDB database. Serwist's default runtime caching is not used
for that reason. After the first visit the list and every card open without a network, from a cold
start too (e2e `offline-shell.spec.ts`). The worker's one runtime route answers links of the original
app, `/tickets/<id>`, with the redirect nginx gives them online, so they open offline too; nginx
redirects by path only (`absolute_redirect off`), since an absolute redirect would name the
container's port instead of the one the browser used.

**New versions.** A new worker waits (no `skipWaiting`, MDN "Using Service Workers"): the app says
that a new version is ready and reloads into it when the user says so (`SKIP_WAITING`, then a reload
once it controls the page, or once it is active for a page of the first visit, which no worker
controls), so no page runs scripts of two builds; a tab that sees another tab take
the new version says so. The previous build's cache is removed once the new one is active. The queue
and the rest of the data are in IndexedDB and are not touched (e2e `app-update.spec.ts`: a change
made with the old version is still queued after the update).

**Look.** One light theme: zinc neutrals, an indigo accent, cards on a quiet background, a layout
that fits a phone. Styles are Tailwind CSS v4, compiled at build time into one stylesheet (Tailwind
"Install with Next.js"; it needs Safari 16.4, Chrome 111 or Firefox 128, Tailwind "Compatibility").
The text font is Inter through `next/font`, downloaded at build time and served with the app's files,
so the browser asks no third party for it and the service worker keeps it for offline use; icons are
`lucide-react` SVGs, hidden from screen readers next to the words they illustrate. The pages have no
style attributes and no `<style>` elements, which lets the CSP refuse inline styles. The status
line, ticket statuses and rejections carry colour and an icon, never colour alone: the words stay.

**States.** Before anyone is signed in: "Starting", then the sign-in form. The app: the storage
cannot be used (private mode, or site data blocked), another tab keeps an older local schema open, the
data is newer than the app, a newer app is open in another tab, the browser closed the database
(its site data cleared, or a disk error; a reload opens it again), each with what to do. The list: loading, not on this
device yet (before the first snapshot, with what loading waits for: the network, a sign-in the
server accepts, an update, or storage), empty, the tickets. The card: no ticket chosen, loading, not
on this device yet (the same reasons), not on this device (deleted, moved to another site, or access revoked), the ticket. A page
that fails to render shows an error boundary (`error.tsx`, `global-error.tsx`) that says the changes
are kept. The status line shows the indicator (3.3.3) and the number of queued changes, with what
the state means; `update-required` comes with a button that takes the new version.

**Edits.** The form does not queue an edit the server would refuse for its values: a changed title
that is empty once trimmed (a new ticket's title is trimmed too, and so is a changed one when sent)
and changed text with characters Postgres cannot store (`isStorableText` in `sync-core`, the check
its mutators use) are pointed out next to their field, and the draft is kept; a field left as it was
is not checked, since it is not sent (queued, the edit would be refused and the form would show the
stored ticket again, losing what was typed). Text fields take no more than the server stores
(`MAX_TITLE_LENGTH`, `MAX_DESCRIPTION_LENGTH`, `MAX_PART_NAME_LENGTH` in `sync-core`, which its
mutators use too).

**Sites.** A ticket is created in a site picked by name. The names come from `/me`, read when the
replicated sites change and kept with the client's state, so they are there offline; a user who
signs in for the first time without a network cannot create a ticket until they are known.

**Rejected changes.** Every rejection is listed with what the change was and why the server
refused it, and with what can be done, acting on the data as it is now:

| Code | Explanation | Actions |
|---|---|---|
| `STATUS_CONFLICT` | Someone set the status first | each step allowed from the status now; keep it |
| `INVALID_TRANSITION` | The state machine has no such step | each step allowed now; dismiss |
| `FIELD_CONFLICT` | Someone changed the same fields: both values are shown | keep mine (an edit based on the values now); keep current |
| `NEGATIVE_QUANTITY`, `QUANTITY_TOO_LARGE` | The quantity now, and the limit | take all of it / raise to the limit; dismiss |
| `NOT_FOUND` | Deleted, moved, or no longer in the user's sites | dismiss |
| `FORBIDDEN` | No access to the site (never had it, or revoked) | for a new ticket, create it in another site of the user; dismiss |
| `ID_CONFLICT` | The id exists | create it again under a new id; dismiss |
| `INTERNAL` | The server failed | try again; dismiss |
| `BAD_ARGS`, `UNKNOWN_MUTATOR` | The values, or the kind of change, were not accepted | dismiss |
| any, after a revocation | The reason is withheld ([3.3.4](#partial-replication-and-access-334)) | dismiss |

An action queues another change that names the rejection (`mutate(…, { resolves: seq })`): the
rejection is removed in the transaction that queues it, and the same transaction checks that it is
still kept, so an answer is queued once whatever the page does in between, and also when two tabs
both still show the rejection: the later answer queues nothing and rejects with
`RejectionAlreadyResolved`, and the panel says it was already answered in another tab. Rejections are keyed by their storage `seq`, since mutation ids start again
from 1 under a new client id.

**Subscriptions.** Components read the client through `useSyncExternalStore` with a `subscribe`
that keeps its identity while the client does (React subscribes again for every new function) and
the client's change counter as the snapshot. Tests count the client's listeners: a component
subscribes once however often it renders, none is left after unmounting the list and the card, and
none on a client replaced by another.

**Evidence.** Web unit tests (`apps/web/test`): every rejection code and its actions, the panel with
two rejections of one mutation id, an action stored atomically and a failed one kept, list and card
states, an edit that sends only the changed fields, an edit with an empty title or unstorable text kept
as a draft, the field limits, the listener counts. E2e: `offline-shell.spec.ts`
(cold start offline: list, card, a ticket created offline, a reload of its card; a status conflict
between two devices with its explanation and an action; a link of the original app, online and
offline), `app-update.spec.ts` (a reload while the
new version waits keeps the old one; a page of the first visit reloads into the new one), and the existing
suites, which now run against the served export; `styles.spec.ts` (the stylesheet and Inter are
applied without a CSP violation, online and from a cold start offline; at 375 px a part with a long
name keeps its quantity on screen).

**Limitations.** Building the web app needs access to Google Fonts: `next/font` downloads Inter
at build time (the browser never asks Google), so a build without that network access fails. Keeping
the font file in the repository (`next/font/local`) would remove that need; the documented
`next/font/google` was kept, since the build machines (CI, `docker build`) have network access anyway.
Whether the browser keeps the data under
storage pressure (`navigator.storage.persist()`) is asked for and not shown: without it the browser
may clear the site's data, the unsynced queue with it, when the device runs out of space.

## Found issues

The defects of the starter code (the `main` branch) in the categories of the task: 1 delivery order
and completeness, 2 retried and parallel pushes, 3 rejection in the middle of the queue, 4
authenticity and access, 5 change-log lifecycle, 6 resources not released, 7 determinism across
environments, 8 client data loss, 9 merging concurrent edits, 10 tests that pass regardless of the
behaviour they name. An item is listed when it is in the starter code, belongs to one of these
categories and breaks something the starter code does; an entry covers every side of its defect.
What the task asks to build, and hardening outside the categories, is described with its area. Each
entry says what is wrong, why it is dangerous, how to reproduce it, how it is fixed, which
alternatives there were, and names the commits.

| Id | Category | Issue | Status |
|---|---|---|---|
| F-25 | 1 | A change that commits after a later one is never delivered | Fixed |
| F-26 | 2 | Parallel copies of one mutation are applied several times | Fixed |
| F-23 | 3 | A rejected mutation fails the whole push and blocks the queue | Fixed |
| F-07 | 4 | Incremental pull returns other sites' changes | Fixed |
| F-08 | 4 | Write access is checked against the `siteId` the client sends | Fixed |
| F-33 | 4 | A client id is not bound to its user | Fixed |
| F-41 | 4 | The stream also takes the token from its URL | Fixed |
| F-34 | 5 | The GC drops changes without telling anyone | Fixed |
| F-35 | 6 | Notification streams are never released, and keep the server from shutting down | Fixed |
| F-37 | 6 | The web app never closes its client and stream | Fixed |
| F-19 | 7 | Mutators are not deterministic: they make up ids and read the clock | Fixed |
| F-10 | 8 | Pending mutations and the list of rejections are lost on reload | Fixed |
| F-11 | 8 | Two tabs sharing a `clientId` lose each other's mutations | Fixed |
| F-30 | 8 | An interrupted sync loses the user's change | Fixed |
| F-27 | 9 | An edit of one ticket field overwrites another client's edit of the other field | Fixed |
| F-01–F-05 | 10 | Five starter tests cannot fail when the behaviour they name is broken | Fixed |

Ids are the ones used in commit messages and pull requests, so they are not consecutive.

### F-25: a change that commits after a later one is never delivered (category 1)

- **What.** A change-log version came from the `bigserial` sequence when the row was inserted, not
  when its transaction committed. A transaction that took version 5 and committed after the one
  that took 6 was invisible to a pull that ran in between; that pull answered `nextCursor = 6`, and
  the next pull asked for versions after 6.
- **Why it is dangerous.** The change is never delivered to that client: it silently diverges from
  the server until it reloads everything. Any two concurrent pushes can cause it.
- **Reproduce.** `commit-order.spec.ts`, "delivers a change that commits after a change with a later
  position in the log": the test's own connection holds an uncommitted row with the id a ticket
  create is about to insert, so the create waits inside its transaction after taking its version
  while a second create commits; no hook in the server.
- **Fix.** Versions come from a one-row table, `log_head` (decision record
  [3.3.1](#protocol-correctness-331)). Appending to the change log is the last statement of every
  writing transaction: one statement takes the next versions from the head (locking its row until
  the transaction ends), inserts the log rows and stamps the changed entities. Every writer holds
  the head from that statement to its commit, so versions are assigned and become visible in commit
  order and without gaps; a reader can never see version 6 before 5. All other locks (the client's
  row, the entity rows: tickets before parts, each by id) are taken before, so the head is held only for the end of the
  transaction. The migration starts the head after the last version the sequence handed out (rows of
  rolled-back inserts or the newest rows removed by the GC may have taken one, and a client may hold
  it as its cursor) and drops the sequence. Also covered by a stress test: 16 writers and 4 readers
  paging with small pages, every reader sees every version exactly once and in order.
- **Alternatives.** See the decision record: an advisory lock with the sequence, a commit-time
  watermark with `xid8` (`pg_snapshot_xmin`), or keeping the sequence and making readers stop below
  the oldest running writer.
- **Commits.** `4f9f4d9` (test), `4dd4f9e` (fix).

### F-26: parallel copies of one mutation are applied several times (category 2)

- **What.** `PushService` read the client's last applied mutation id with a separate query, outside
  the transaction that applied the mutation and without a lock. Copies of one push that arrive at
  the same time all read the same id and all apply the mutation. A copy that arrived after a
  rejection was answered `duplicate`, without the reason.
- **Why it is dangerous.** Retries are normal for an offline-first client (a lost answer, a flaky
  network delivering a request twice): of 50 copies of `part.adjust (+1)` pushed at once about 20
  were applied, so the quantity grew by 20. A client whose first answer was lost never learns why
  its mutation was refused.
- **Reproduce.** `duplicates.spec.ts`: 50 parallel copies in each of 100 rounds, overlapping
  batches of one client, parallel and retried copies of a rejected mutation.
- **Fix.** The mutation's transaction first locks the client's row (`SELECT … FOR UPDATE`, creating
  it on the first push) and reads the last applied id there, so copies and different mutations of
  one client run one after another and each sees what the previous one committed. The mutator runs
  in a savepoint taken after the lock (rolling back to it keeps the lock, PostgreSQL 13.3.2). The
  outcome of every mutation is stored in `mutation_results` in the same transaction; a copy of a
  handled mutation is answered with it: the rejection with its code and details, or `duplicate`
  for an applied one. `clients.user_id` now references `users`. The result of an applied mutation
  goes with the log entries of its change; a copy older than that is answered `duplicate`, and its
  client has to reload anyway. A rejection keeps its reason for `MUTATION_RESULT_RETENTION_SECONDS`
  and its code for good, so a copy that arrives however late is answered `rejected`
  ([3.3.6](#change-log-lifecycle-336)).
- **Alternatives.** A unique key on `(client_id, mutation_id)` alone: it stops the second
  application only when the insert of the key comes before the mutation's writes, and the loser's
  answer still has no reason. An advisory lock per client: the same serialisation as the row lock,
  but outside the data and easy to forget in another code path. Serializable isolation: correct,
  but a conflict becomes a retry of the whole transaction, and retries are what caused the problem.
- **Commits.** `e5831da` (test), `9755602` (fix).

### F-23: a rejected mutation fails the whole push and blocks the queue (category 3)

- **What.** On the server, `PushService` does not catch `MutationRejected`: any mutation the mutator
  rejects (`STATUS_CONFLICT`, `NOT_FOUND`, `NEGATIVE_QUANTITY`, `BAD_ARGS`, …) makes the push answer
  500, and the client's last mutation id does not advance. In the client, which already handles a
  `rejected` result, `SyncClient.mutate` derives the next id as `lastMutationId + pending.length + 1`:
  once a rejected mutation leaves the queue without that id advancing, the
  next mutation gets the rejected one's id.
- **Why it is dangerous.** The client never learns the reason and retries the same batch forever;
  every mutation queued after the rejected one is blocked (a poison mutation). A reused id is taken
  for a duplicate, so the server drops the new mutation.
- **Reproduce.** `rejections.spec.ts` and `client-ids.spec.ts` ("tells the client that a create was
  rejected with ID_CONFLICT"); `client.spec.ts`, "never reuses a mutation id after the server
  rejects a mutation". In the simulation the server side shows as the signature
  `rejected-mutation-500` in the `rejections` and `full` profiles (see [Simulation](#simulation)).
- **Fix.** Each mutation's transaction runs the mutator inside a savepoint. A rejection rolls back
  to it, which undoes the mutator's writes and the locks they took, and the same transaction then
  advances the client's last mutation id, exactly as an application does: the rejected mutation is
  final, and the ones after it are applied. The answer names the reason:
  `{ id, status: 'rejected', code, message, details? }` (codes and details in
  [3.3.5](#merge-semantics-335)), and the client drops the mutation from its queue and keeps the
  rejection for the user. In the client, ids come from a counter that only grows, stored with the
  queue (F-10): each `mutate` takes the next one, and an answer of the server can only move the
  counter past its last applied id, never back. The characterization test "leaves no trace of a
  mutation that the mutator rejects" changed with this fix: it pinned the 500 behaviour (last
  mutation id left at 1) and now expects the rejection in the answer and the id advanced. In the
  simulation, rejections are checked by code: a profile may only see the codes its actions can cause
  (`unexpected-rejection`).
- **Alternatives.** Rolling back the whole batch: one bad mutation would still block every other
  one. A transaction per mutation without a savepoint, recording the rejection in a second
  transaction: between the two, a retried copy of the mutation could run again. Answering 4xx for
  the batch: the client could not tell which mutation was refused. For the ids, keeping the formula
  and relying on the server to advance its id on a rejection: any answer that removes a mutation from
  the queue before the id catches up (a lost response, a future server) would reuse an id again.
  Random ids per mutation: the server could no longer tell a gap from a duplicate, and ordering would
  need another field.
- **Commits.** `1a3c31e`, `34047d5` (tests), `5120e40` (`ID_CONFLICT` test), `c0e1b7d` (simulation
  corpus), `9df3a24` (client fix), `3c0b884` (rejection format), `78ef268` (savepoints), `0abb406`
  (server fix).

### F-07: incremental pull returns other sites' changes (category 4)

- **What.** `PullService.pull` filters by the user's sites only when `cursor` is 0; every later
  pull returns changes of every site.
- **Why it is dangerous.** Any technician receives every site's tickets after the first sync, and
  the client shows and keeps them.
- **Reproduce.** `pull-access.spec.ts`, "incremental pull returns only changes for sites the user
  can access"; in the simulation, the signature `foreign-site-rows` in the `multi-site` and `full`
  profiles (from the first runs of any seed).
- **Fix.** Every page is filtered by the sites read in the page's snapshot, from any cursor, and
  lists them, so the client also drops what it holds of other sites
  ([3.3.4](#partial-replication-and-access-334)).
- **Alternatives.** Filtering in the client: the data would still leave the server.
- **Commits.** `1bac9ad` (test), `fa7ffb0` (fix).

### F-08: write access is checked against the `siteId` the client sends (category 4)

- **What.** `authorize` checks `mutation.args.siteId`, not the site of the row the mutation
  changes. Every mutator that reads a row is affected: with `siteId: North` a technician of North
  changes the title (`ticket.update`), the status (`ticket.setStatus`), deletes (`ticket.delete`,
  with the parts), adjusts parts (`part.adjust`) and adds parts (`part.add`) of a South ticket. The
  rejections also tell another site's data: `ticket.setStatus` of a South ticket was answered
  `STATUS_CONFLICT` with its current status in the details, a missing ticket `NOT_FOUND`.
- **Why it is dangerous.** Any technician can change or delete the tickets of every site and read
  their status, knowing only an id.
- **Reproduce.** `write-access.spec.ts`: one test per mutator, and "answers a mutation of another
  site's ticket exactly like one of a ticket that does not exist".
- **Fix.** The check moved below the mutators into the mutation's transaction: a stored row of a
  site the user cannot access reads as missing (so the answer is the one for a missing row, without
  details), and a write to a site the user cannot access is `FORBIDDEN`; the `siteId` argument is
  ignored ([3.3.4](#partial-replication-and-access-334)). `authorize` is gone.
- **Alternatives.** A check in each mutator: every new mutator would have to remember it. A route
  guard: it sees the request, not the rows the mutator reads.
- **Commits.** `9edc67e`, `9549933` (tests), `4911186` (fix).

### F-33: a client id is not bound to its user (category 4)

- **What.** The server takes any client id with any token. The `clients` row records the user who
  pushed first, but nothing checks it. Another user who knows a client id can push mutations under
  it; the owner's next mutation with the same id is then answered `duplicate` and dropped by the
  owner's client. Pull, and a push without mutations, also return the last mutation id of any client
  id.
- **Why it is dangerous.** A user can make another user's changes disappear without anyone being
  told. Client ids are random UUIDs, so this needs one to leak (for example from a log of pull URLs).
- **Reproduce.** `client-ownership.spec.ts`: "does not let another user's push take the next
  mutation id of the owner's client", "does not tell another user the last mutation id of the owner's
  client in a pull" and "… in an empty push".
- **Fix.** Push (an empty batch too), pull and retire under another user's client id are answered
  403 `CLIENT_FORBIDDEN` before anything is applied or read, and logged as a security event without
  the token. The client that gets it continues under a new id with its queue renumbered.
- **Alternatives.** Client ids derived from the user: an id chosen by the client is needed before
  the first request, offline. Answering 404: the id is random, there is nothing to hide, and the
  client must tell this case apart to take a new id.
- **Commits.** `b481bba` (known-defect test, outcomes replayed to the owner only), `9549933`,
  `8ca1a3e` (tests), `e577dbf`, `be4db1e` (fix).

### F-41: the stream also takes the token from its URL (category 4)

- **What.** The authentication guard accepts `?token=` on `/sync/stream`, a second way to
  authenticate the same request, and the original web app used it, since `EventSource` sends no
  headers.
- **Why it is dangerous.** The token, which never expires, ends up in the browser's history, the
  access logs of every proxy on the way and `Referer` headers.
- **Reproduce.** `token-in-url.spec.ts`, "does not open the event stream".
- **Fix.** Only the `Authorization` header is read, on every route
  ([Authentication of the event stream](#authentication-of-the-event-stream)); the client reads the
  stream with `fetch` and the header.
- **Alternatives.** A cookie, or a short-lived ticket for the URL (see the decision record).
- **Commits.** `9549933` (test), `67b553d` (fix).

### F-34: the change-log GC drops changes without telling anyone (category 5)

- **What.** The GC deleted every change-log entry older than the retention, with nothing to mark
  where the log now started. A pull with a cursor before the deleted entries answered 200 with the
  changes that were left, as if nothing were missing. A new client pulled from 0 and got only the
  entities whose history was still in the log. And `created_at` is the mutation's clock reading,
  taken before its commit (or, in the original code, the start of its transaction), so it does not
  grow with the version: deleting by age could remove a newer version and keep an older one.
- **Why it is dangerous.** A client that was offline longer than the retention, which is exactly
  the field technician's case, silently misses changes and never converges; a client installed after
  the first GC run never sees older tickets; a hole in the log loses a change even for a client that
  is up to date. Nobody is told.
- **Reproduce.** `log-compaction.spec.ts`: "brings a client that was offline longer than the
  retention up to date, queue included" and "gives a client that starts after the GC every live
  entity of its sites" (production `SyncClient` over HTTP, the GC run at a later virtual time), and
  "removes only a prefix of the log, even when a later version carries an earlier timestamp" (the
  test holds a row so that the mutation that read the earlier time commits last). In the simulation,
  the reference server's `compact-without-floor` defect shows up as `divergence`.
- **Fix.** Decision record [3.3.6](#change-log-lifecycle-336): the GC removes prefixes by version and
  raises `log_floor` in the same transaction; pulls below the floor get 410 `RESET_REQUIRED`;
  `GET /sync/snapshot` and the client's reload; results of applied mutations expire with the log,
  while tombstones and the codes of rejections are kept for good. The
  migration starts the floor below the oldest kept entry, so clients of a database the original GC
  already pruned are reset instead of missing changes.
- **Alternatives.** Compacting to the latest change per entity, or partitioning the log (see the
  decision record); keeping the original GC and making clients reload on a timer, which still loses
  changes between two reloads and reloads everyone needlessly.
- **Commits.** `54c3486` (test), `f17f51d` (fix).

### F-35: notification streams are never released, and keep the server from shutting down (category 6)

- **What.** `StreamService` added every stream's response to a set and never removed it; nothing was
  written to an idle stream. And `app.close()` closes the HTTP server, which waits for every open
  connection, while an event stream never ends.
- **Why it is dangerous.** Every reload of a page left a subscriber behind for the life of the
  process: memory grows, and every notification writes to dead sockets. Without traffic a proxy
  drops an idle stream, and neither end notices a dead connection. A deploy or restart hangs until
  the orchestrator kills the process, which cuts the requests in progress too.
- **Reproduce.** `stream.spec.ts` (integration, over real HTTP): a client goes away and the count
  stays at 1; a hundred connections and closes; no byte on an idle stream; "lets the application
  close while a stream is open".
- **Fix.** The stream is a `@Sse()` Observable: Nest unsubscribes when the connection closes, and the
  teardown removes the subscriber. The handler is synchronous, since Nest 10 listens for the close
  only once the handler has returned its Observable. An idle stream gets a `heartbeat` event every
  `STREAM_HEARTBEAT_MS` (Nest 10 cannot write SSE comments); pokes are merged within 250 ms; a client
  whose writes stay backed up for a whole interval is dropped. On shutdown,
  `StreamService.onModuleDestroy` ends every stream and refuses new ones; how the HTTP server then
  closes is part of [3.3.3](#offline-first-client-333).
- **Alternatives.** Keeping `res.write` and removing the subscriber on `res.on('close')`: works, but
  bypasses the framework's SSE support and its backpressure handling. For the shutdown,
  `forceCloseConnections: true` (a standard Nest option): destroys every socket, also those of pushes
  in the middle of their answer.
- **Commits.** `0da3a2d`, `cf610a7` (tests), `4fdea61`, `d1f61da` (fixes).

### F-37: the web app never closes its client and stream; a disposed client keeps working (category 6)

- **What.** The provider started a `SyncClient` and an `EventSource` for every token and never
  stopped them; `dispose()` did not abort the request in flight, and an answer that arrived after it
  was still stored.
- **Why it is dangerous.** After a change of token the old client keeps retrying and writes the old
  user's state into the shared storage; connections and timers leak.
- **Reproduce.** `dispose.spec.ts` (every request in flight is aborted; nothing is written after
  `dispose()`). The provider: `provider-cleanup.test.tsx` (web) disposes the client and closes its
  storage on unmount, when an open finishes after the unmount, when another tab signs the user out
  and when another user signs in; each case fails once the release it checks is taken out of
  the provider (`app/_session/open-client.ts`), as the starter provider had none.
- **Fix.** Every request carries an abort signal tied to the client, and a request that ends after
  `dispose()` rejects instead of returning its answer (`4e8aaac`). The provider's effect disposes the
  client and closes its storage in its cleanup, also when the cleanup comes before the asynchronous
  open finished (`e84f17b`); development renders use React strict mode, which runs effects twice and
  shows a missing cleanup at once.
- **Alternatives.** One client in a module variable for the life of the page: strict mode would no
  longer make two, but a change of token still has to dispose of the old one. Leaving it to the page
  unload: the browser closes the connections then, but not when the token changes.
- **Commits.** `26d01b8` (test), `4e8aaac`, `e84f17b` (fix).

### F-19: mutators are not deterministic: they make up ids and read the clock (category 7)

- **What.** `ticket.create` called `crypto.randomUUID()` itself: the client ran it once per
  recomputation of its optimistic view and the server once more, so every run produced another id.
  `createdAt` and `updatedAt` came from `new Date()` inside the mutators; on
  the server, a row's data took the Node clock while its change-log entry
  (`created_at DEFAULT now()`) and the GC cutoff took Postgres's clock.
- **Why it is dangerous.** An optimistic ticket changed its id on every render, so its link broke
  at once; edits and parts added to it before the first sync named an id the server never stored
  and were refused (`NOT_FOUND`); after the sync the ticket "jumped" to the server's id. The
  optimistic row changed its timestamps on every recomputation of the view, the client and the
  server stored different times for one change, two clocks on one server disagree under skew, and
  nothing could be driven by a test clock.
- **Reproduce.** Ids: `mutators.spec.ts` ("creates the ticket under the id the client chose",
  "writes the same ticket every time…"), `client.spec.ts` ("keeps an optimistic ticket under the id
  the caller chose"), `client-ids.spec.ts` ("stores a created ticket under the id the client
  chose"). Clocks: `mutators.spec.ts` ("takes the timestamps … from the transaction"),
  `client.spec.ts` ("keeps the timestamps of an optimistic ticket stable…"), `server-clock.spec.ts`
  ("stamps a mutation's row and its log entry with one server clock"). The property tests in
  `determinism.spec.ts` run every mutator with `Math.random`, `Date` and `crypto` stubbed out. With
  the old id put back they fail on a minimal `ticket.create`, and so does a baseline simulation
  seed; with the old clock put back, one simulation seed gives two different traces
  (`detection.spec.ts`).
- **Fix.** `ticket.create` takes a required UUID `id` that the caller generates before queueing (the
  web app uses `crypto.randomUUID()`). Since ids now come from the client, the server must never let
  one id name two rows: creates go through `MutatorTx.insert`, which the server executes as
  `INSERT … ON CONFLICT DO NOTHING RETURNING` and rejects with `ID_CONFLICT` when the id is taken by
  a live row, a deleted row (tombstone) or a concurrent insert (it waits for that transaction and
  then sees the conflict). The original upsert would have let a create overwrite another site's
  ticket or revive a deleted one; `client-ids.spec.ts` checks both and 20 rounds of two concurrent
  creates with one id (exactly one applies). Time comes from `MutatorTx.now()`: on the client, the
  time the mutation was queued, kept with it; on the server, a `Clock` provider (`SystemClock` in
  production), read once per mutation and also used for `change_log.created_at` and the GC cutoff.
  An ESLint override forbids `Date`, `crypto`, `performance`, `globalThis`, timers and
  `Math.random()` in the mutators file (`mutator-lint.spec.ts` checks that the rules report each of
  them).
- **Alternatives.** A temporary client id that the server maps to a real one: every later queued
  mutation that names the ticket would need rewriting. Catching the unique violation (23505) instead
  of `DO NOTHING`: the error aborts the transaction, so it needs a savepoint around every insert. A
  `SELECT … FOR UPDATE` existence check: it locks nothing when the row does not exist yet, so two
  concurrent creates both pass it. The client sends its own time and the server keeps it: client
  clocks are wrong and untrusted. Postgres `now()` everywhere: the mutator runs in Node and would
  need the time passed in anyway, and `now()` is the transaction's start time.
- **Protocol change.** `ticket.create` requires `id`.
- **Commits.** `6d3bf48`, `b8479c4` (tests), `5120e40`, `7f88005` (fixes), `abafac7` (lint rules).

### F-10: pending mutations are lost on reload (category 8)

- **What.** The client persisted the server's rows and its cursor (in `localStorage`) but not its
  queue, and kept the list of rejected mutations only in memory.
- **Why it is dangerous.** Work done offline disappears when the page reloads, and so does the
  reason a change was refused: the user cannot tell that it never reached the server.
- **Reproduce.** `client.spec.ts`, "keeps unsynced mutations across a reload" (an `it.todo` in the
  starter); `idb-storage.spec.ts`, "serves a client across a reload"; e2e `offline-client.spec.ts`,
  "keeps changes made without the server across a reload".
- **Fix.** The client's whole state (meta, rows, queue, rejections) is in its storage, IndexedDB in
  the browser (`IdbSyncStorage`, through `idb`), and every change of it is one transaction. A
  mutation is shown once it is stored (see [3.3.3](#offline-first-client-333)).
- **Alternatives.** The queue in `localStorage` next to the state: synchronous, a few megabytes for
  every origin, no transactions across keys, shared by every tab without any coordination. A queue
  kept in memory and written on `beforeunload`/`pagehide`: browsers do not guarantee those events
  (a crash, a killed mobile tab).
- **Commits.** `f943f8d` (test), `373c2a8` (fix).

### F-11: two tabs sharing a `clientId` lose each other's mutations (category 8)

- **What.** Tabs shared `clientId` and storage but allocated mutation ids in memory, so both used
  id 1 and the server dropped the second as a duplicate.
- **Why it is dangerous.** A user with two tabs open loses changes without any message.
- **Reproduce.** `client.spec.ts`, "does not lose mutations when two tabs share one clientId" (an
  `it.todo` in the starter); `tabs.spec.ts` (a property test over any order of mutations, syncs
  and tabs closing); e2e "lets two tabs of one user work at once".
- **Fix.** The storage gives a mutation its id in the transaction that queues it, so ids are unique
  however many tabs queue (`373c2a8`); and one tab talks to the server for all of them (Web Locks and
  BroadcastChannel, `298850b`), reading the queue as stored right before each push, so it never sends
  a batch with a gap in the ids.
- **Alternatives.** A client id per tab: the server would see every tab as its own device, and a
  closed tab's queue would be stranded. A SharedWorker owning the queue: not available in Safari
  before 16 or on Chrome for Android.
- **Commits.** `f943f8d` (test), `373c2a8`, `298850b` (fix).

### F-30: an interrupted sync loses the user's change (category 8)

- **What.** Two ways. The client dropped a mutation from its queue as soon as the push answered that
  it was applied, and again as soon as any pull page reported a last mutation id covering it, even
  when the change itself was still on a later page: its view is the pulled state plus the queue, so
  until a later pull delivered the change the user's edit was gone from the screen. And the client
  stored its last applied mutation id only after a completed pull: when a push
  was applied, the pull after it failed and the page was reloaded, it numbered again after the stale
  id; the server answered the next mutation as a duplicate of the old one with that id, and the
  client dropped it.
- **Why it is dangerous.** Interrupted syncs are the normal case for this client (a dropped
  connection between push and pull, or between two pages). The user sees the change vanish and may
  enter it again, which creates a real duplicate; or, after a reload, a new change is shown as synced
  although the server never applies it, and nobody is told.
- **Reproduce.** `acknowledgement.spec.ts` and `reload.spec.ts` in `packages/sync-core/test`.
- **Fix.** An applied (or duplicate) result carries the change-log version of the mutation's last
  change. The client keeps the mutation in its queue, applied optimistically but not sent again,
  until its cursor reaches that version, and then drops it, so it is never shown twice either. A
  mutation without a version (it changed nothing) or with a version the cursor already passed is
  dropped at once. The last mutation id a pull reports removes mutations whose push answer was lost
  only on the last page (`hasMore` false): that page comes from the same snapshot as the id, and the
  pages before it held every change up to it. The client also stores its state, the last applied id
  included, right after every push answer, so ids after a reload continue after the last one the
  server handled.
- **Alternatives.** Using only the pull's last mutation id on the last page: a client that never
  reaches the end of the log under constant writes would never shorten its queue. Keeping the
  server's rows of a mutation in the push answer: the answer would grow with the mutation and
  duplicate what the pull delivers. For the ids, storing only the next one: the same effect, but a
  second storage format next to the state. Random ids: the server could no longer tell a gap from a
  duplicate (see F-23).
- **Commits.** `ec9fe40`, `479a024` (tests), `9ad66be`, `5a998ac` (fixes).

### F-27: an edit of one ticket field overwrites another client's edit of the other field (category 9)

- **What.** `ticket.update` always wrote both the title and the description, with the values the
  user's form held. Two technicians who edit the same ticket offline, one the title and one the
  description, sync in some order, and the second sync writes back the first one's field as it was
  before. An edit of one field alone was refused (`title` was required) or emptied the description.
- **Why it is dangerous.** A confirmed edit is lost silently, on every client and the server. The
  convergence check cannot see it: every client loses the same edit, so they all still converge.
- **Reproduce.** `merge.spec.ts`. In the simulation, the property "no lost edits" reports it as
  `lost-edit` (`detection.spec.ts` puts the original behaviour back).
- **Fix.** An edit names only the fields the user changed, with `base`: the value each had on the
  user's screen (`ticketEdit()` in `sync-core` builds it; the ticket page and the simulation use it).
  Edits of different fields merge. An edit of a field someone else changed since is rejected with
  `FIELD_CONFLICT`, naming for each such field the value it has now and the one the user typed, so
  the user can keep either (decision record [3.3.5](#merge-semantics-335)). An edit without `base`
  writes its fields (the last write in server order wins), so mutations queued by the original
  client still apply. The simulation's edits change one field or both, and the profiles allow
  `FIELD_CONFLICT` as a legitimate rejection.
- **Alternatives.** Last writer wins per field without a base: different fields merge, but of two
  edits of the same field one disappears without anybody being told, which the task asks to avoid.
  A version per ticket (optimistic locking of the row): edits of different fields would conflict
  too. Merging text (operational transform, CRDT): out of scope (task, section 9).
- **Commits.** `b9d7f5e` (test), `bcff851` (fix), `ec2ef0a` (simulation property).

### F-01–F-05: five starter tests cannot fail when the behaviour they name is broken (category 10)

- **Why it is dangerous.** The suite reported access, merge and protocol rules as tested while they
  were broken or unchecked, so a change that broke them stayed green.
- **Reproduce.** `scripts/audit-starter-tests.sh` (results in
  [Changes to starter tests](#changes-to-starter-tests)). For F-01, F-02, F-03 and F-05 it breaks
  the behaviour the test is named after and runs the starter test and its replacement. For F-04 it
  breaks nothing: the starter code itself lacks the behaviour its test names.

| Id | Starter test | Why it could not fail | Fix, and the alternative not taken | Commits |
|---|---|---|---|---|
| F-01 | `pull.spec.ts`, "only returns changes for sites the user can access" | The database was mocked so that every query returned no rows: a pull that ignores access entirely still returns nothing (it did: F-07) | Replaced by `pull-access.spec.ts` on Postgres: the initial and the incremental pull are filtered by site. A mock that evaluates `WHERE` would re-implement SQL and test the mock | `1bac9ad` |
| F-02 | `mutators.spec.ts`, "rejects an invalid status transition" | The assertion sat in a `catch` with no assertion count, so an allowed transition passed; the other rejection tests accepted any `MutationRejected`, whatever its code, which clients act on | Every rejection test requires the exact code and an unchanged state; "creates a ticket" checks that one row is written. `expect.assertions(1)` alone would leave codes and state unchecked | `9766718` |
| F-03 | `client.spec.ts`, "numbers local mutations sequentially" | It counted rows and pending mutations and never read an id (the ids the server deduplicates by): it passed with every id equal to 1; "shows a locally created ticket…" counted rows only | A recording transport captures what is pushed and the test expects ids `[1, 2, 3]`; the optimistic create checks the row's content. Reading the client's private queue would tie the test to its internals, not to what the server receives | `a96263e` |
| F-04 | `access.spec.ts`, "rejects a mutation on a site the user cannot access" | It only varied the `siteId` argument the client sends, so it stays green while the code lets a technician change another site's ticket by naming their own site (F-08). Its fake database answered every query alike, and the admin branch was untested | The `authorize` tests went with `authorize`: the real rule is decided on the stored rows and tested on Postgres (F-08, fixed). `access.spec.ts` tests `accessibleSites` for a technician and an admin, with a fake that answers by table and user and fails on any other query | `9edc67e`, `4911186` |
| F-05 | `sync.integration.spec.ts`, "sync protocol (integration)" | It ran `SELECT 1`, and was skipped without `DATABASE_URL`, so CI stayed green with no integration test | A harness with a database per test file, the real app and fixtures; characterization tests of authentication, push, pull, duplicates, order, malformed input, atomicity and the GC; `REQUIRE_DB=1` makes a missing database a failure. Failing every run without a database would keep the unit tests from running on a machine that has none | `d9d4b23`, `a9c598a` |

## Changes to starter tests

| Starter test | Change | Reason |
|---|---|---|
| `packages/sync-core/test/mutators.spec.ts` | Rejection tests require the exact code and unchanged state; "creates a ticket" checks that one row is written | F-02 |
| `packages/sync-core/test/client.spec.ts` "shows a locally created ticket…" | Checks the row content, not only the count | F-03 |
| `packages/sync-core/test/client.spec.ts` "numbers local mutations sequentially" | Checks the ids the client pushes | F-03 |
| `packages/sync-core/test/client.spec.ts` two `it.todo` | Real tests (`f943f8d`) | An `it.todo` never runs: both behaviours read like a specification, were broken and were checked by nothing (F-10, F-11) |
| `packages/sync-core/test/mutators.spec.ts` "creates a ticket in the open status" | Passes an `id`; the fake transaction implements `insert` and `now` | Protocol change of F-19: `ticket.create` requires a client-chosen id and writes through `MutatorTx.insert`; timestamps come from `MutatorTx.now` (F-19) |
| `packages/sync-core/test/client.spec.ts` "shows a locally created ticket…", "numbers local mutations sequentially" | Every `ticket.create` passes an `id` | Protocol change of F-19 |
| `packages/sync-core/test/mutators.spec.ts` "creates a ticket in the open status" | Reads the created row with optional chaining (`created?.status`) | `sync-core` compiles with `noUncheckedIndexedAccess`: an array element may be `undefined`, so the type checker rejects the unguarded access |
| `packages/sync-core/test/client.spec.ts` `OfflineTransport` | Implements `snapshot` (it fails like the other requests) | Protocol change of F-34: a `Transport` also reads snapshots, and a client without a stored state starts with one |
| `packages/sync-core/test/client.spec.ts` (all) | Clients are disposed in `afterEach`, not at the end of the test body: a failing assertion skipped `dispose()`, the client's retry timer stayed alive and Jest never exited | A failing test must fail, not hang |
| `packages/sync-core/test/client.spec.ts` (all that call `mutate`) | `await client.mutate(...)`; the tests that read the view right after it are `async`; the unsendable-arguments test expects a rejection instead of a throw | The queue is written to IndexedDB before a mutation is shown, so `mutate` is asynchronous (F-10) |
| `packages/sync-core/test/client.spec.ts` fake transports | Pull answers and snapshot pages carry `head` | The head bounds every sync under constant writes ([3.3.3](#offline-first-client-333)) |
| `packages/sync-core/test/client.spec.ts` "retries and stamps optimistic rows…" | The client gets `random: () => 0.5` and the retry comes after 500 ms instead of 5 s | Retries use exponential backoff with jitter (task 3.3.3) instead of a fixed 5 s |
| `packages/sync-core/test/client.spec.ts` the reload test | Waits for `ready` before it reads the view | The client loads its state from IndexedDB asynchronously (F-10) |
| `packages/sync-core/test/client.spec.ts` (all that name a client or answer with ids) | The client id `c1` becomes a UUID constant, and the mutation ids of fake answers and mutations are built with `asMutationId`; no assertion changed | Mutation and client ids are branded types, so a version cannot stand in for a mutation id; a client id is a lower-case UUID (the server accepts only UUIDs, see [3.3.1](#protocol-correctness-331)) |
| `apps/server/test/access.spec.ts` | Tests `accessibleSites` for a technician and an admin; the fake answers per query and fails on any other | F-04: the starter fake answered every query alike, and the admin branch was untested |
| `apps/server/test/access.spec.ts` | Imports `accessibleSites` from `src/access/access` | The server's files are grouped by NestJS module ([Overview](#overview)); no assertion changed |
| `apps/server/test/access.spec.ts` `authorize` tests | Removed with `authorize`; the tests of `accessibleSites` stay | F-08: write access is no longer decided by a function of the mutation's arguments but on the stored rows in the mutation's transaction, tested on Postgres (`write-access.spec.ts`, `access-matrix.spec.ts`, `foreign-writes.property.spec.ts`) |
| `packages/sync-core/test/client.spec.ts` fake transports | Pull answers and snapshot pages list the user's `sites`; the site constant moved up to be shared | A pull answer without the list of sites is refused, since the list decides what the client drops ([3.3.4](#partial-replication-and-access-334)) |
| `apps/server/test/pull.spec.ts` | Removed; replaced by `test/integration/pull-access.spec.ts` | F-01 |
| `apps/server/test/sync.integration.spec.ts` | Removed; replaced by `test/integration/sync.characterization.spec.ts` | F-05 |
| Jest configuration | Server tests resolve the workspace packages from source; integration tests are a separate project with global setup | Tests could pass against a stale `sync-core` build; integration tests need a database per file |

All files, the starter's included, were formatted with Prettier in a separate formatting-only
commit (`88d20f0`), listed in `.git-blame-ignore-revs` so that `git blame` skips it.

Evidence, from `scripts/audit-starter-tests.sh`. It compares two fixed versions, so it reports the
same however the code changes later: the starter code (`main`) and `476961a`, the merge of the
change that rewrote these tests (today's versions of the replacements run with the rest of the test
suite). For F-01, F-02, F-03 and F-05 a hand-written edit breaks the behaviour the starter test is
named after: the starter test still passes, while its replacement fails, and passes on the intact
code. F-04 needs no edit, since the starter code itself breaks what its test names. A result counts
only if tests ran: Jest also exits with success when a name filter matches no test. Each check needs
one chosen edit applied to two versions, so a mutation testing tool such as StrykerJS, which
generates its mutants with its own mutators, is not used here.

| Finding | Sabotage | Starter test, sabotaged | Replacement, sabotaged | Replacement, intact | Verdict |
|---|---|---|---|---|---|
| F-01 | pull ignores the site filter | PASS | FAIL | PASS | vacuous starter test |
| F-02 | invalid status transition is allowed | PASS | FAIL | PASS | vacuous starter test |
| F-03 | all local mutations get id 1 | PASS | FAIL | PASS | vacuous starter test |
| F-05 | push reports applied mutations as duplicates | PASS | FAIL | PASS | vacuous starter test |

F-04: no sabotage; the starter code lets a technician change another site's ticket (F-08). The starter access.spec: PASS; tests of the stored row that reproduce the defect: 2.
The two `it.todo`: the starter client.spec reports 2 todo tests (never executed); the replacement runs 2 tests that assert the behaviour.

## Simulation

A seeded, deterministic simulation of several clients working through an unreliable network
against the real server on a real Postgres, written as fast-check model-based tests. The engine is
`packages/sim` (no server code); the binding to the server, the CI corpus and the `npm run sim`
command are in `apps/server/test/simulation`. Why it is built this way:
[decision record](#deterministic-simulation-332).

A **run** is one scenario that fast-check generates; a search tries a number of runs from one
**seed**, and fast-check names each run by its **path** (`0`, `1`, … for the runs of a search, longer
paths such as `12:3:0` for shrunk scenarios).

```mermaid
flowchart LR
  seed[seed] --> gen["fast-check: fc.commands"]
  gen --> open[open: every client syncs]
  open --> faults["fault phase: commands via fc.asyncModelRun"]
  faults --> heal["heal: deliver, answer, advance timers"]
  heal --> check{"liveness and convergence"}
  check -- violation --> shrink["shrink (seed + path, time limit)"]
  shrink --> report["report: seed, path, replayPath, steps, trace"]
  check -- ok --> next[next run]
```

### What a run does

Every run builds the profile's sites, users and tokens (derived from positions, not drawn at
random) on an emptied database. Then:

1. **Open.** Every client syncs once, as the web app does on start.
2. **Fault phase** (up to 180 commands, fast-check `fc.commands` weighted per profile). Each
   command is one step:

   | Step | What happens |
   |---|---|
   | `act` | A user acts on what their client shows: creates or edits a ticket, changes its status, deletes it, adds a part, adjusts a quantity, moves a ticket to another of the user's sites. The rows are those the client shows, which may still include a site whose access was just revoked; new tickets and moves go to sites the user can access now. Text is mostly plain, sometimes non-ASCII or emoji, sometimes exactly at a length limit (a description longer than its limit has an emoji across the cut); in the rejection profiles sometimes empty, too long, with NUL or with an unpaired surrogate. Most actions target a few shared rows, as technicians of one site work on the same jobs |
   | `sync` | A client syncs, as when the user asks for it |
   | `deliver` | The oldest request of a client reaches the network, with a request fault (below) |
   | `respond` | The oldest answer the server produced for a client goes back, with a response fault |
   | `redeliver` | A stale copy of an earlier request reaches the server again |
   | `tick` | Virtual time advances (up to 8 s), firing due timers such as the client's retries (backoff from 1 s) and request timeouts |
   | `link` | A client's link goes down, comes back, or starts losing every answer |
   | `compact` | The server runs its change-log GC at the current virtual time (the simulation runs with a retention of one hour) |
   | `away` | A client's link goes down and two hours of virtual time pass at once (fake-timers `setSystemTime`: pending timers move with the time, so no thousand retries fire); after a `compact`, its cursor is behind the floor and the client is reset when it comes back |
   | `reload` | The page of a device reloads: its leading tab is disposed at once, whatever it is doing (a request in flight, a write about to start), and a new tab opens on the device's storage |
   | `tab` | A second tab of the device opens on the same storage, or, with two open, the leading one closes and the other takes over (tabs are coordinated like browser tabs, `TabGroup`) |
   | `poke` | The notification stream of a device delivers a poke the server sent for another device's change |
   | `drop-stream` | The notification stream of a device breaks; the client reopens it with its backoff (a link going down breaks it too) |
   | `revoke`, `grant` | An administrator takes a site away from a technician, or gives one more, in the server's tables between two requests; the devices of that user with an open stream get a poke, as from the server's next heartbeat (profiles `access` and `full`) |

3. **Heal.** Every link comes back and faults stop. Requests and answers are delivered and time
   advances to the next timer until nothing is in transit and no client has pending mutations;
   then every client syncs once more. The system gets 400 steps for this.

**Faults.**

| Kind | Fault | Effect on the server | Effect on the client |
|---|---|---|---|
| Request | `drop-request` | never sees it | `fetch` fails |
| Request | `duplicate` | handles it twice in a row | gets the second answer |
| Request | `hold-copy` | handles it now and once more later (`redeliver`) | gets the first answer |
| Request | `hang` | handles it | never gets an answer; the connection never closes, until the client's request timeout |
| Request | `cut-request` | gets half of the body (answers 400, applies nothing); a request without a body never reaches it | gets no answer |
| Response | `drop-response` | already handled it | `fetch` fails |
| Response | `bad-gateway` | already handled it | gets a 502 from a "proxy" |
| Response | `truncate` | already handled it | gets half of the body |
| Link | `down` | sees nothing from the client | every request fails |
| Link | `responses-lost` | handles every request | never gets an answer (one-way partition) |
| Clock | skew | — | the client's clock is off by up to 90 s |

### Properties

- **Liveness.** After the network heals, every client's queue drains within the heal budget. A
  client with a tab still busy at the end is a livelock.
- **Convergence.** Then every open tab of every client holds exactly the server's live rows of the
  sites its user can access, with the same contents (key order ignored); a tab other than the leading
  one is named `<client>/tab<n>`. When some clients never drained, the others
  are still checked: they sync once more with only their own requests delivered, so the server's
  rows do not change, and are compared like after a full heal. A client stuck on a tolerated known
  defect therefore never hides a lost row elsewhere. Rows of sites the user cannot access are
  reported as `foreign-site-rows`, and anything else (a missing, different or stale row of the
  user's own sites) separately as `divergence`, so a tolerated leak never hides a wrong row either. The server's rows are read straight from the
  `entities` table and the accessible sites come from the run's fixtures and its own record of the
  `revoke` and `grant` steps: neither goes through the server's pull path or access checks, so the
  system is never its own oracle.
- **Access on the wire** (3.3.4). Every pull and snapshot answer, as the network carries it, holds
  changes or rows of the sites the user can access at the moment the server answered it, and lists
  exactly those sites; anything else is `foreign-site-answer`. Requests are handled one at a time
  and access changes only between steps, so that moment is known.
- **No lost edits** (category 9). Every title and description of a live ticket holds the value of
  the last applied mutation that wrote that field: an edit of one field never undoes another
  client's edit of the other. The expected value comes from the push requests and answers the
  network carried, not from the server: the arguments of each mutation answered `applied`, in the
  order of the answers (the server handles one request at a time), with the documented rules of what
  `ticket.create` and `ticket.update` write. A ticket written by a mutation whose first answer was
  lost (it shows up only as `duplicate`) has no known place in that order and is not checked.
  Convergence alone cannot see such a loss: the client and the server run the same mutators, so
  both lose the edit the same way.
- **Quantities** (category 9 and effectively-once application). Every live part holds the quantity
  it was added with plus the delta of every adjustment answered `applied`, each counted once,
  whatever order they came in; anything else is `wrong-quantity`. It is derived from the requests
  and answers the network carried, so an adjustment the server applied again for a duplicated, held
  or retried copy, or one it lost, shows up, which convergence cannot see for the same reason as
  above. A part adjusted by a mutation whose first answer was lost is not checked.
- **Rejections reach the user** (3.3.1). Every open tab of a client keeps, for the user to see, a
  rejection of each of its mutations the server rejected, with the code of the server's first
  answer, and no other; anything else is `lost-rejection`. A rejection whose answer was lost reaches
  the client through the copy it sends again, which the server answers with the original outcome.
- **No lost mutations** (category 5 and the reset). Every mutation a client queued was handled by
  the server: its last mutation id, read straight from the `clients` table, equals the number of
  mutations the client queued, and the queue is empty. A reset that dropped a queued mutation, or a
  client that dropped one it was never answered for, shows up as `lost-mutation`.
- **Determinism.** A seed run twice gives the same traces, byte for byte (compared by SHA-256), and
  replaying one run from its seed and path gives the same trace again. The trace holds only semantic facts:
  steps, requests and answers (status, body digest, the class and code of server-side exceptions),
  final client states; no host time or host-specific text.

Each violation has a **signature**:

| Signature | Meaning | Defect of the starter code it found |
|---|---|---|
| `rejected-mutation-500` | a queue never drained because the server answered 500 to a mutation it rejected | F-23 |
| `unexpected-rejection` | the server rejected a mutation with a code none of the profile's actions can cause | — |
| `lost-edit` | a ticket field does not hold the last applied write of that field | — |
| `foreign-site-rows` | a client holds rows of a site its user cannot access | F-07 |
| `foreign-site-answer` | a pull or snapshot answer carried or listed a site the user could not access when it was answered | — |
| `stuck-request` | a client waits forever on a request that never completes | the original client had no request timeout ([3.3.3](#offline-first-client-333)) |
| `livelock` | a queue never drained for another reason | — |
| `divergence` | a client's rows differ from the server's within its sites | — |
| `client-error` | the client code threw (for example while computing its view) | — |
| `lost-mutation` | a client's queue is empty but the server never handled some of its mutations | — |
| `wrong-quantity` | a part's quantity is not its added quantity plus every applied adjustment, each once | — |
| `lost-rejection` | a client does not keep a rejection the server answered, or keeps one it never made | — |

### Profiles

| Profile | Sites, users, clients | Actions | Faults | Tolerated signatures |
|---|---|---|---|---|
| `baseline` | 1 site, 3 technicians, 4 devices (one technician on two), each with one or two tabs | create, edit, add part, increase quantity: nothing the server can reject | all but `hang` | none: must converge on every seed |
| `rejections` | as `baseline` | all, including status races, deletes against edits, adjustments near zero, invalid text | all but `hang` | none; every rejection must carry a code the actions can cause |
| `multi-site` | 2 sites; a technician of each, one of both, an admin; 4 clients | as `baseline` | all but `hang` | none |
| `access` | 3 sites; users as `multi-site`, the technician of both sites on two devices (5 clients); access revoked and granted | as `baseline`, and moving tickets; `NOT_FOUND` and `FORBIDDEN` expected for writes queued before a revocation or a move | all but `hang` | none |
| `full` | as `multi-site`, access revoked and granted | as `rejections`, and moving tickets | all, `hang` included | none |
| `two-instances` | as `full`, against two server instances on one database: requests and GC runs alternate between them in a fixed order | as `full` | as `full` | none |

A profile may produce only its tolerated signatures; anything else fails. Each tolerated signature
is a known-defect test in the corpus, so the change that fixes the defect sees "appears fixed - flip
it" and removes the signature from the profile. Each profile also has minimums for the average per
seed of its run statistics (every fault kind occurs, timers fire, clients write rows another client
wrote last, the rejection profiles see rejections), so a profile cannot quietly stop exercising what
it is for. Lowering a minimum needs a reason here.

Every profile weighs the steps alike: `act` 60, `deliver` 60, `respond` 60, `sync` 15, `tick` 15,
`redeliver` 10, `link` 8, `poke` 5, `compact` 4, `away` 3, `reload` 2, `tab` 2, `drop-stream` 2;
`revoke` and `grant` 6 each in `access` and 2 each in `full`, where moving a ticket has the action
weight 6 and 3. The minimums per seed cover every network fault (hung requests, which only `full`
has, 0.2), the log lifecycle (0.8
compactions, 0.5 periods away, 0.1 resets), the client (0.3 reloads, 0.3 tab changes, 0.6 pokes,
0.15 dropped streams), writes to a row another client wrote last (0.4, or 0.2 with two sites, where
users see fewer of each other's tickets), and in `access` one revocation, one grant and one move per
seed (0.4, 0.3 and 0.3 in `full`). The contention minimum is low because every client starts from a
snapshot and every stream that opens and every poke queues a pull: more exchanges wait on the network,
so the views users act on are older, and raising the weight of `act` does not change that. The
engine's own tests average the minimums over 200 runs of the in-memory server: over 60 runs the
rarest statistic, resets in `full`, varies between 0.07 and 0.23 from one seed to another.

### Reproducing a failure

`npm run sim` searches every profile (or one, `--profile`) for `--runs` scenarios from `--seed`
(without `--seed`, one derived from the current time, which it prints). It stops a profile at its
first violation that the profile does not tolerate, shrinks it for up to `--shrink-ms` (default
120 s; `0` reports the failure as found) and prints:

```text
Simulation failed: profile <name>, seed <seed>, path <path> (trace <hash>)
  - <signature> at <client>: missing=… unexpected=… different=…
Replay: npm run sim -- --profile <name> --seed <seed> --path <path> --replay-path '<hint>' --shrink-ms 0 --trace
Scenario (shrunk from <n> to <m> steps in <k> shrinks):
  0. act c1 edit-ticket
  1. deliver #0 fault=duplicate
  …
Last 60 trace lines:
  …
```

The `Replay` line runs exactly that scenario again, skips further shrinking (`--shrink-ms 0`), and
prints its full trace (`--trace`). As soon as a profile is done, its summary shows how many runs
showed each signature, their paths and the average run statistics. A later failure or Ctrl+C does
not lose it. Progress goes to stderr
with the runs per second and the estimated time left. Profiles are independent, so a long search
can run one process per profile (`--profile`) in parallel; each uses its own database. Exit codes: 0 no unexpected violation, 1 unexpected violations, 2 invalid options,
130 interrupted (Ctrl+C finishes the current scenario and cleans up; a second Ctrl+C quits at once).
All options: `npm run sim -- --help`.

`npm run sim` creates a migrated throw-away database next to `DATABASE_URL` and drops it at the end,
also after the first Ctrl+C; a second Ctrl+C exits at once and leaves it behind
(named `fs_test_<start time>_sim_…`; the global setup of the integration tests drops such databases
once they are older than six hours).

**Common issues.**

- *`DATABASE_URL is not set`* (exit 2): start Postgres (`docker compose up -d postgres`) and pass
  `DATABASE_URL=postgres://fieldsync:fieldsync@localhost:5432/fieldsync`.
- *`--path needs the --seed it was found with`*: a path means nothing without its seed; copy the
  whole `Replay` line.
- *A replay passes although the search failed*: compare its trace with the original. If this happens
  during automatic shrinking, the search stops with `failed once but passed on replay`. Investigate
  the difference in the code under test or the harness.

### CI corpus and budget

The integration job runs `npm run test:sim` (`corpus.ts`): from seed 1, the first 40 runs of
`baseline` and the first 20 of each other profile, `access` included (the runs fast-check
generates first, so no scenario is chosen for being convenient), the check that one seed gives the same traces twice on the
real server, the binding's own tests and the detection checks below. The first unexpected failure
of a profile is shrunk for up to 60 s. Budget: 60 s on the CI runner (about 45 s locally); the step
has a 5-minute timeout as a safety net only, since a timing assertion would be flaky on shared
runners. Changing a seed, a run count or the budget needs a reason here. `two-instances` is not in the
corpus: it would take the step past its budget, and CI checks two instances on every push with
`two-instances.spec.ts` and the smoke profile of the [Load test](#load-test); it is searched locally
(see Results).

The `sim-cli` job checks the command itself on Linux, macOS and Windows without a database
(`scripts/sim-cli-smoke.sh`: help, version, option errors, exit codes).

### Checks of the harness itself

- The engine runs against an in-memory reference server in its own tests (`packages/sim/test`),
  with defects that can be switched on: a row that pull never returns, rejections answered with 500,
  other sites' rows in incremental pulls, a push that always fails, corrupted rows, INTERNAL
  rejections, an edit that empties the description it leaves out, a server that ignores changes of
  access, an adjustment applied again for each copy, a copy of a rejected mutation answered as a
  duplicate. Each must be reported with its signature, a search must stop at the first such run,
  and the correct server must converge on every run of every profile, `full` with its hung requests
  included. A following tab that rereads the queue but not the rows must be reported as a
  `divergence` of that tab. The profile minimums are checked there as averages over 200 runs.
- Every network fault has a test of its own (`network.spec.ts`), and so do the virtual clock
  (`clock.spec.ts`) and the oracle (`oracle.spec.ts`). Shrinking is tested end to end: a failure
  shrinks to fewer steps that still fail, and its seed, path and `replayPath` replay it to the same
  trace.
- Against the real server, putting a determinism defect back into `ticket.create` must fail the
  simulation: an id made up by the mutator fails a baseline run, a wall-clock timestamp (both
  F-19) makes one seed give two different traces, and a `ticket.update` that empties the
  description an edit leaves out, as the original one did (F-27), is reported as `lost-edit`
  (`detection.spec.ts`).

### Results

A local search of 1000 runs per profile from seed 20261129
(`npm run sim -- --profile <name> --seed 20261129 --runs 1000`, the six profiles in parallel, about
10 minutes) finds no violation at all: no data of a site the user could not access in any answer or
on any client, no divergence, lost edit, lost mutation, unexpected rejection or stuck request.

| Profile | Runs without violations | Revocations per run | Grants per run | Moves per run | Server rejections per run | Resets (410) per run | Time per run |
|---|---|---|---|---|---|---|---|
| `baseline` | 1000 / 1000 | — | — | — | 0.54 | 0.30 | 569 ms |
| `rejections` | 1000 / 1000 | — | — | — | 2.50 | 0.29 | 565 ms |
| `multi-site` | 1000 / 1000 | — | — | — | 0.41 | 0.30 | 571 ms |
| `access` | 1000 / 1000 | 1.69 | 1.91 | 3.02 | 3.95 | 0.26 | 571 ms |
| `full` | 1000 / 1000 | 0.66 | 0.45 | 0.73 | 3.52 | 0.28 | 548 ms |
| `two-instances` | 1000 / 1000 | 0.66 | 0.45 | 0.73 | 3.52 | 0.28 | 551 ms |

`two-instances` generates the same scenarios as `full` from a seed (only the server differs), so its
statistics match; each of its requests and GC runs went to the other instance than the one before.
Times are with six processes at once; one profile alone runs at about 250 ms per run. Per run of
`full` on average: about 90 fault-phase steps, 5.7 dropped requests, 1.3 duplicates, 1.3 held copies
redelivered later, 0.4 hung requests, 0.9 cut requests, 2.4 dropped answers, 0.7 bad gateways, 0.7
truncated bodies, 1.6 links down, 0.5 one-way partitions, 0.7 reloads, 0.7 tab changes, 1.1 pokes,
1.5 compactions and 0.3 resets. Taking the purge of revoked sites out of the client, or the loading
of granted ones, fails the `access` profile within its first ten runs from seed 1
(`foreign-site-rows`, `divergence`).

**Seeds that found defects of the starter code.** The counts are from the original searches of
1000 runs per profile. The listed paths were verified on the parent of the corresponding fix with
`npm run sim -- --profile <name> --seed <seed> --path <path> --shrink-ms 0 --trace`.

| Defect | Signature | Seed | Runs that showed it | Verified paths | Fix |
|---|---|---|---|---|---|
| F-23: a rejected mutation fails the push | `rejected-mutation-500` | 1 | `rejections` 703 / 1000, `full` 644 / 1000 | 0 | `0abb406` |
| F-07: incremental pull returns other sites' changes | `foreign-site-rows` | 20261126 | `multi-site` 877 / 1000, `full` 777 / 1000 | 0, 1, 2 | `fa7ffb0` |
| The original client has no request timeout | `stuck-request` | 20261126 | `full` 415 / 1000 | 1 | `c1605bb` |

### Limitations

- **No real concurrency.** Requests reach the server one at a time, so races between transactions
  (the change-log ordering of category 1, parallel duplicates of category 2) are out of the
  simulation's reach. They are tested concurrently on Postgres: `client-ids.spec.ts`,
  `commit-order.spec.ts`, `duplicates.spec.ts` and `lock-order.spec.ts`.
- **Simulated stream.** The stream is the simulated network's, not the server's SSE endpoint:
  opening it says `ready`, a push the server applied makes a poke wait for every other device with
  an open stream, and the `poke` step delivers it. The stream endpoint itself is tested over real
  HTTP (`stream.spec.ts`), across two instances (`two-instances.spec.ts`), in the browser (e2e) and
  under load ([Load test](#load-test)). `two-instances` alternates requests between two instances, so
  no instance may keep state the other needs; the poke path between them is not simulated.
- **One storage per device in memory** (`MemoryStorage`): IndexedDB is tested on fake-indexeddb and
  in Chromium, not in the simulation.
- Access changes come from outside the server's API (an administrator's change in the tables), as
  the application has no endpoint for them.
- Traces are compared within one environment; a different Node.js or Postgres version may change
  response bodies (for example error messages) and with them the trace digest, but not whether a
  run passes. A new fast-check version may generate different scenarios from the same seed, so the
  corpus and the documented paths above hold for the locked version.

## Load test

```bash
npm run load                         # full: 250 clients, 120 s (the numbers below)
npm run load -- --profile smoke      # 200 clients, 20 s, as CI runs it
npm run load -- --help               # --clients, --duration, --pause, --seed, --threads, --report, --keep-database
```

**Method.** The command builds the server, creates a database of its own next to `DATABASE_URL`,
migrates it with the real migration command, and starts **two server processes** (`dist/main.js`)
on it. It seeds 10 sites and one technician per five clients (a third of them on two sites), and
drives **real `SyncClient`s** over HTTP and the SSE stream, each with its own storage in memory,
spread over **worker threads** of its own process (half of the machine's cores by default,
`--threads`; the servers and Postgres need the rest). The main thread plans the failures from the
seed and checks convergence; each thread acts for its clients and records what they wrote and
saw, with the time, and the run joins the records at the end. The plan of a seed does not depend on
the number of threads. Half of the clients write through the instance that holds their stream and half
through the other one, so every change has readers whose poke crosses instances. Each client acts
after a pause drawn from an exponential distribution (mean 3 s): creates tickets, edits titles and
descriptions, changes statuses, adds and adjusts parts, moves tickets between its user's sites,
deletes, on the rows it holds, as a user of the web app would, so rejections come from real races.
Failures, on a schedule the seed fixes:

- **disconnections**: at any time about 10 % of the clients are offline, each for 1 to 10 s (their
  requests fail, their stream breaks; mutations keep queuing);
- at 40 % of the run, the database **terminates the listening sessions** of both instances;
- at 60 %, instance b is **killed with SIGKILL** in the middle of its pushes and started again on the
  same ports after 2 s.

While the clients are acting, before terminating the listening sessions, two additional readers
check **SSE delivery** in both directions between the instances. Each uses a separate site and waits
on its original stream after its first sync. A push to the other instance must make it receive a
poke and pull the probe ticket. A failed probe fails the run. The probe requests contribute to the
server-side metrics.

Then the actions stop, every load client comes back online, and the run checks **convergence** with
the simulation's oracle: every client must hold exactly the server's rows of its user's sites, with
an empty queue. It fails on divergence and on any 5xx or failed connection outside the window of the
killed instance (from the kill to 5 s after its restart): what is wrong on any machine. Latency is
reported, not asserted (see below why).

Delivery is measured end to end: each title a client writes is unique, and the time from the
writer's `mutate` to another client holding it is recorded for every reader. *Steady* counts
deliveries with writer and reader online throughout and no injected failure in between; *online
readers* drops only the reader's own time offline; *all* is every delivery. The server's histograms
(`fieldsync_poke_delay_seconds`, `fieldsync_change_delivery_seconds`) come from `/metrics` of both
instances, b's before its death included. The report also says how busy the busiest client thread
was while the clients acted (share of the time its event loop was busy, and its event-loop delay):
a delivery measured end to end also waits for the other clients' work on its threads.

**Results** (full profile, seed 20261130, three runs in a row; Apple M1, 8 cores, 16 GB; Node.js 20.19,
Postgres 16.16 in Docker; clients on 4 threads, both servers and the database on the same machine):

| What | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| Clients, users, sites, instances, client threads | 250, 50, 10, 2, 4 | same | same |
| Mutations queued by clients (in about 120 s) | 9787 (81/s) | 9771 (81/s) | 9755 (81/s) |
| Server outcomes: applied, rejected, copies | 9686, 92, 49 | 9647, 119, 45 | 9622, 126, 69 |
| Rejections by code: `NOT_FOUND` (deleted or moved meanwhile), `NEGATIVE_QUANTITY`, `STATUS_CONFLICT` | 53, 30, 9 | 74, 33, 12 | 90, 27, 9 |
| Delivery to another client, steady: p50, p95, p99 | 395, 1158, 3779 ms | 438, 1229, 3819 ms | 577, 1630, 3801 ms |
| Delivery to another client, online readers: p50, p95, p99 | 449, 4511, 8104 ms | 493, 4039, 8012 ms | 626, 4464, 8322 ms |
| Delivery to another client, all: p50, p95, p99 | 498, 6312, 11060 ms | 543, 6365, 11284 ms | 686, 6596, 11476 ms |
| Server: commit to poke, p50, p95, p99 (about 93 000 pokes) | 173, 437, 487 ms | 176, 442, 489 ms | 187, 456, 492 ms |
| Server: write to pull by another client, p50, p95, p99 (about 308 000 changes pulled, offline readers included) | 212, 4322, 8900 ms | 221, 4411, 8950 ms | 247, 4573, 9090 ms |
| Change log at the end | 10009 entries, 4.4 MB | 9984, 4.5 MB | 9960, 4.4 MB |
| Full reloads | 251 snapshots | 250 | 250 |
| Failures injected: offline periods, listening sessions terminated, instances killed | 546, 2, 1 | 546, 2, 1 | 544, 2, 1 |
| Errors outside the kill window; failed requests inside it (refused by the dead instance, all retried) | none; 1016 | none; 1035 | none; 1091 |
| Convergence after the actions stopped | 3.0 s | 2.9 s | 3.3 s |
| Busiest client thread: busy; event-loop delay p99, max | 28 %; 13, 40 ms | 28 %; 13, 31 ms | 28 %; 13, 191 ms |

Full reloads are the snapshots of the clients' first starts, no 410: a run is shorter than the
retention (resets are exercised by the simulation and `log-compaction.spec.ts`). The server counts
each first page of a snapshot it serves, so a client that loses the answer (offline, or its instance
killed) and asks again counts twice, and the count can exceed the clients (251 in run 1).

**Reading the latency.** The client threads are not what the figures measure: the busiest one was
busy 28 % of the time, with an event-loop delay p99 of 13 ms, so a client acts and reads as soon as
the system lets it. 95 % of the pokes go out within 437 to 456 ms of the commit. The end-to-end
figures add the writer's push (a mutation waits for a running sync of its client), the reader's pull
and its storing. They rose from run to run (steady p50 395, 438, 577 ms), each run on a database of
its own, and the server's own write-to-pull figures rose with them (p50 212, 221, 247 ms), so the
spread is the system's on this machine, where both servers, Postgres in Docker and the clients share
eight cores, not the harness's. Failures and convergence do not vary: every run converges with no
error outside the kill window. The run reports latency instead of asserting it: a threshold here
would judge the machine as much as the system; an objective needs the servers and the database on
hardware of their own.

## Indexes

**Access queries.** With every pull page filtered by the user's sites, a page of a technician
whose sites change rarely walked the log's primary key over every other site's changes. Measured with
`EXPLAIN (ANALYZE, BUFFERS)` on 1 000 000 log entries over 100 sites and 300 000 entities, after
`ANALYZE` (local Postgres 16):

| Query | Without the index | With it | Index |
|---|---|---|---|
| Pull of a site without recent changes (`WHERE version > $1 AND version <= $2 AND site_id = ANY($3) ORDER BY version LIMIT 501`), from cursor 0 / from the middle of the log | parallel sequential scan, 35 ms / 21 ms | 0.05 ms / 0.008 ms | `change_log_site_version_idx (site_id, version)` |
| Pull of busy sites (1 site / 10 sites) | — | 9.5 ms / 0.7 ms: the planner keeps the primary key, whose order the page needs | `change_log_pkey` |
| Snapshot page of one site (`?sites=`) | — | 2.6 ms; on small sites the planner takes `entities_site_idx` | `entities_snapshot_idx` |
| Sites of a user (`user_sites WHERE user_id = $1`) | — | 0.08 ms | `user_sites_pkey` |
| User of a token (`users WHERE token_hash = $1`) | — | a sequential scan on 300 users (cheaper than the index there), the index on 10 000 | `users_token_hash_key` |

The new index costs one more entry per change written: the push benchmark (`npm run test:bench`)
gave 607 to 638 mutations per second and a p95 of 50 to 55 ms with and without it, within the
noise between runs. That p95 is at the 50 ms bound set for this benchmark
([3.3.1](#protocol-correctness-331)) on the same machine even without the index, so the benchmark is close to its limit there. Not added, though
planned: `user_sites (site_id)` and `clients (user_id)`, since no query reads those tables by those
columns (sites and users are never deleted), and each would cost every write. The pull reads each
change's `data`, so a covering index would copy the log; a page reads at most 501 rows from the
table. `indexes.spec.ts` checks the plans of these queries on 200 000 log entries over 100 sites
after `ANALYZE`: no sequential scan of the log or the entities, and the index named for each. The
index is built concurrently by a migration outside a transaction, which drops an invalid index left
by a failed build first.

**Log lifecycle.** The indexes of the GC and snapshot queries, each chosen with `EXPLAIN (ANALYZE, BUFFERS)` before and
after, on a database of 1 000 000 log entries over 100 sites, 300 000 entities (10 % deleted) and
500 000 mutation results (local Postgres 16):

| Query | Without the index | With it | Index |
|---|---|---|---|
| Snapshot page in the middle of a site of 100 000 rows (`WHERE NOT deleted AND site_id = ANY(…) AND (site_id, entity, id) > (…) ORDER BY site_id, entity, id LIMIT 501`) | 19 ms, 50 101 rows read through `entities_site_idx` and sorted | 2.6 ms, index scan of 501 rows | `entities_snapshot_idx (site_id, entity, id) WHERE NOT deleted` |
| Results of the applied mutations of one batch | 25 ms (sequential scan) | 2 ms | `mutation_results_applied_version_idx (version) WHERE status = 'applied'` |
| Next batch of the log (`WHERE version > floor ORDER BY version LIMIT 5000`) | — | 7 ms, primary key | `change_log_pkey` |
| Expired results without a version, 5000 at a time | 72 ms with `IN (subquery)` (hash join over the whole table) | 8.7 ms with `ctid = ANY(ARRAY(subquery))` (TID scan) | — |
| Pick of expired results without a version, on 600 000 results of which 400 000 kept rejections (reason cleared) and 6000 expiring (`WHERE version IS NULL AND status = … AND created_at < cutoff ORDER BY created_at LIMIT 5000`) | 9.1 ms (applied, through `mutation_results_applied_version_idx`) and 16.7 ms (rejected, parallel sequential scan); 16.5 ms per run once nothing is left to expire | 1.6 and 1.4 ms, index scans; 0.4 and 0.02 ms once nothing is left | `mutation_results_expiring_idx (created_at) WHERE version IS NULL AND (status = 'applied' OR message IS NOT NULL)` |

On sites of about 2000 rows the planner keeps using `entities_site_idx` with an incremental sort
(1.3 ms per page); the snapshot index matters for large sites, where the sort would read the whole
site up to the page and make a snapshot quadratic. The expiring index holds only the results that
are still to expire: kept rejections, which only grow, leave it when their reason is cleared, so a
run never reads them again. `change_log_created_idx` was dropped: since the GC
removes the log by version, no query filters it by `created_at`, and every write paid for it. The
plans were checked with `EXPLAIN (ANALYZE, BUFFERS)` on that database; the migration builds and
drops the indexes concurrently.

## Observability

### Logs

The server writes one JSON record per line to stdout (pino through `nestjs-pino`), at `LOG_LEVEL`
and above. Every record of a request carries its `requestId`, which the answer returns in
`X-Request-Id`; the id is always the server's own (one a caller chose could be its token, and would
be logged and echoed). When the request ends, one record says how: the route, status and duration,
and the `userId` and `clientId`, at `info`, `warn` for 4xx (refusals are security events: a bad
token, another user's client id, too many requests) and `error` for 5xx. Probes of `/health` are
not logged.

Every record written while a mutation is handled carries its `clientId`, `mutationId` and
`mutation` (the mutator's name), whatever logged it, the database layer included (an
`AsyncLocalStorage` context that pino adds to each record): a rejection is logged at `info` with its
code (`mutation.rejected`), an applied mutation or a copy at `debug`. Records of the GC and of the
change listener carry `task`. Each record has a fixed `msg` and an `event` name
(`client.refused`, `stream.refused`, `stream.token_invalid`, `db.query_failed`, `listen.lost`,
`gc.collected`, …) with the facts as fields, never interpolated into the text.

No secret reaches the log: the serializers keep an allow-list (of a request its id, method, path
without the query string and route; of an error its type, message, stack and code, not the
parameters a failed query's error carries, nor the driver's `detail`), and `redact` removes the known
secret paths again in case a raw object gets through. `secrets-in-logs.spec.ts` takes every path that
logs about a request (refusals, the stream, a failed query on the authentication path, a stream whose
access check fails with the query's error object, start-up with demo users, a token sent as the
request id or in the URL) and finds no form of any token at any level: as sent, or its hash in hex,
base64, as Node prints a Buffer or as JSON writes one.

### Metrics

`GET /metrics` (Prometheus text format, `prom-client`) is served on its own port, `METRICS_PORT`,
listening on `METRICS_HOST` (loopback unless set): the API's port never serves it. In compose it
listens inside the network and is not published on the host. Labels take values from fixed sets only
(codes, outcomes, route templates, table names), never a user, client or site id, so the number of
series does not grow with the data (`metrics.spec.ts` adds 20 users and sites and finds no new
series).

| Metric | Type | Labels | What |
|---|---|---|---|
| `fieldsync_change_delivery_seconds` | histogram | | Task 3.3.8, write to delivery to another client: for every change a pull returns, the time since it was written (the server's clock stamped both), except the changes of the pulling client's own mutations (`change_log.client_id`, never sent to clients). An offline client's pull counts its time offline; changes a device wrote under a client id it then gave up (after a 409 or a 403) count as delivered to another client when it pulls them under the new id |
| `fieldsync_poke_delay_seconds` | histogram | | From a change being announced in its transaction to the poke being written to a stream, on every instance |
| `fieldsync_mutations_total` | counter | `outcome`: applied, rejected, duplicate | Mutations handled; a copy counts as a copy, whatever its original outcome |
| `fieldsync_mutations_rejected_total` | counter | `code` | Task 3.3.8: rejections by code, each mutation once. Every code is exported from 0 at start-up, so `increase()` sees the first rejection of a code (an alert on `INTERNAL` fires on one) |
| `fieldsync_streams_open` | gauge | | Task 3.3.8: open notification streams of the instance |
| `fieldsync_change_log_entries` | gauge | | Task 3.3.8: size of the change log, `head − floor` (versions have no gaps and the GC removes a prefix, so no rows are counted) |
| `fieldsync_change_log_head_version`, `…_floor_version`, `fieldsync_change_log_bytes` | gauge | | The log's version range, and its size with its indexes |
| `fieldsync_resets_total` | counter | `route`: pull, snapshot; `reason`: below_floor, ahead_of_head | Task 3.3.8: full reloads the server asked for (410 `RESET_REQUIRED`) |
| `fieldsync_snapshots_started_total` | counter | | Full snapshots started: new clients and clients after a reset |
| `fieldsync_http_request_duration_seconds` | histogram | `route` (template), `method`, `status_class` (`2xx` … `5xx`, `aborted` when the connection closed before the answer) | Request durations, streams excluded (their duration is the connection's) |
| `fieldsync_db_pool_connections` | gauge | `state`: total, idle, waiting | The instance's database pool |
| `fieldsync_table_dead_tuples` | gauge | `table`: log_head, log_floor, change_log, clients, mutation_results | Dead rows of the tables every write updates or the GC deletes from (`pg_stat_user_tables`) |
| `fieldsync_db_oldest_xmin_age_seconds` | gauge | | Age of the oldest transaction of the database that holds back vacuum (`backend_xmin`) |
| `fieldsync_notification_queue_usage_ratio` | gauge | | `pg_notification_queue_usage()`: NOTIFY fails at commit when the queue is full |
| `fieldsync_listen_connected`, `fieldsync_listen_reconnects_total`, `fieldsync_notifications_received_total` | gauge, counters | | The change listener |
| `fieldsync_metrics_collect_errors_total` | counter | `source` | Scrapes that could not read the database |
| `process_*`, `nodejs_*` | | | prom-client's default metrics |

The figures from the database are read by one read-only query per scrape with a 2-second statement
timeout; when the database does not answer, the scrape still succeeds with the other figures and
counts the failure (the time limit covers the wait for a pooled connection too). They are the same
on every instance: aggregate them with `max`, the counters with `sum`. The two delays compare a time
taken on the instance that applied the change with one taken on the instance that delivers it, so
they assume the hosts' clocks are synchronized (NTP); a negative difference counts as zero. Without the `pg_read_all_stats` role, `pg_stat_activity` shows the server only its own
sessions, so the oldest transaction is then among those. `metrics.spec.ts` moves each metric with the
event it counts.

### Health

`GET /health/live` checks nothing outside the process, so an orchestrator restarts the server only
when it hangs, not when the database is away. `GET /health/ready` (`@nestjs/terminus`) is up when the
database answers within a second, no migration is pending, the change listener is connected (without
it, the instance's streams get no pokes) and the server is not shutting down: on SIGTERM it turns down
at the first shutdown hook, before connections close. Answers name only the failed checks, nothing
about the database (`health.spec.ts`). `GET /health` keeps its original answer. The Docker image's
health check asks `/health/ready`, so compose starts the web app once the server can serve.

### Alerts

`ops/prometheus/alerts.yml` holds the alerting rules; CI checks them and runs their unit tests
(`alerts.test.yml`) with `promtool`. The objective they watch: 95 % of pokes within 1 s of the
commit. Runbook:

| Alert | Meaning | First steps |
|---|---|---|
| `FieldSyncNotListening` (critical) | An instance has not listened for changes for 2 min; its streams get no pokes (it is not ready) | Its log (`listen.lost`, with the error); the database's reachability from it; `pg_stat_activity` for a session named `fieldsync-server-listen` |
| `FieldSyncNotificationQueueFilling` (critical) | The notification queue is over half full; when full, every write fails | A listening session that does not read: an instance whose event loop is blocked (CPU, memory); Postgres logs name the session that holds the queue back |
| `FieldSyncServerErrors` (critical) | Over 1 % of requests fail with 5xx for 10 min | Records at `error` (`http.unhandled`, `db.query_failed`); `fieldsync_db_pool_connections`; the database's health |
| `FieldSyncPokesSlow` | p95 of pokes over 1 s for 10 min | Write throughput (`fieldsync_http_request_duration_seconds` of push), lock waits on `log_head`, CPU of the instances |
| `FieldSyncInternalRejections` | A mutation was rejected as `INTERNAL`: it fails the same way on every attempt, a defect | The `mutation.failed` record with its `clientId`, `mutationId` and stack |
| `FieldSyncLongTransaction` | A transaction has held back vacuum for over 10 min, and still does 5 min later | `pg_stat_activity` ordered by `xact_start`; dead rows of `log_head` and `change_log` grow meanwhile |
| `FieldSyncDatabasePoolWaiting` | Requests of an instance wait for a database connection for 5 min | `DB_POOL_MAX` against the load; slow queries in the log (`db.query_slow`) |

### Tracing

Not used, by decision: the task asks for logs, metrics and health; there is one service and one
database, and a request is followed through `requestId`, `clientId` and `mutationId` in the log.
OpenTelemetry would add an SDK, a collector and a trace store for no question the log cannot answer
here; it becomes worth it once requests cross several services.

## Limitations & what we'd do differently

- **Runtime and framework versions are kept as they are** (Node 20, NestJS 10, Next.js 14) by
  decision; only the lockfile is new. Node 20 left long-term support in April 2026. `npm audit`
  reports 18 known vulnerabilities (critical in `next` and `cross-spawn`; high in `multer` through
  `@nestjs/platform-express`, in `lodash` and `js-yaml` through `@nestjs/swagger`, in `postcss`
  and in `eslint-config-next`; moderate ones elsewhere). The server reaches none of the critical
  or high ones:
  - `body-parser` is raised to 1.20.9 with an npm `overrides` entry (NestJS 10 pins 1.20.4): before
    it, one request with a compressed body and trailing bytes crashed the process, with no token
    needed, since bodies are parsed before authentication (GHSA-27r3-jxmh-p828);
  - the API has no multipart endpoints, so `multer` is never used; the JSON body limit is set
    explicitly (`JSON_BODY_LIMIT_BYTES`);
  - Swagger builds the API description from the code's decorators at start-up, so no input reaches
    `lodash` or `js-yaml`; `postcss` and `eslint-config-next` run only at build time;
  - `cross-spawn` (a command injection through batch files on Windows) is used by ESLint, Jest and
    the command-line tool of `typeorm`'s `glob`: development tools and a command nothing runs.

  None of the flaws of `next` can be reached: the web app is a static export served by nginx, so no
  Next.js server code runs ([Frontend](#frontend-339)); `next` runs only at build time. The
  upgrade path is Node 22 or 24 LTS, NestJS 11 and a current Next.js release, each with its own
  change and the full test suite as the safety net.
- `typeorm` is flagged (moderate) through its `glob` dependency's command-line tool, which is never
  run: migrations are listed explicitly, not globbed.
- Docker base images use tags, not digests: `node:20.19-alpine` and
  `nginxinc/nginx-unprivileged:1.30-alpine`, the stable branch of nginx, which its maintainers
  rebuild with Alpine's fixes. CI reports the images' known vulnerabilities (Trivy, HIGH and
  CRITICAL) in the job summary without failing the build. In the server image they come from the
  kept Node.js version: the `node:20.19-alpine` tag is no longer rebuilt, so its Alpine packages
  and its copy of npm (`cross-spawn`, `tar`) keep theirs; the server does not run npm. In the web
  image they are the Alpine packages fixed after the tag's last rebuild.
- The web app must be served from a secure context (HTTPS, or `localhost`): like the original
  code, it creates client, ticket and part ids with `crypto.randomUUID`, which browsers expose only
  there.
- Access (see [3.3.4](#partial-replication-and-access-334)): an open stream learns of a revocation
  or a replaced token within a heartbeat (its pokes carry no data); every pull and snapshot page
  lists the user's sites; creating a row under an id another site holds is answered `ID_CONFLICT`.
  Request limits and the stream limit are kept per instance, so N instances allow N times as much.
  Tokens never expire and there is no endpoint to manage users, sites or access: an administrator
  changes them in the database. The demo tokens are short and well known (`SEED_DEMO`, development
  only).
- Writes are serialized on the change log's head for the last statement of each mutation, which
  bounds write throughput per database (see [3.3.1](#protocol-correctness-331)).
- Fan-out across instances (see [Architecture & data flow](#architecture--data-flow)): the listening
  connection needs a session of its own, so it cannot go through a pooler in transaction mode
  (PgBouncer's default); give it the database's address or a pooler in session mode. Every mutation
  that changes data sends a NOTIFY in its transaction, and Postgres serializes the commits of
  notifying transactions on its notification queue (as it does on the log head already); a full
  queue would stop every write
  (`FieldSyncNotificationQueueFilling` warns at half). Pokes are best effort by design: a client
  learns of every change by pulling, a poke only makes it pull sooner.
- Observability: the log goes to stdout and the metrics are pulled; shipping, storing and alerting
  are the platform's (the alerting rules are in `ops/prometheus`, without a Prometheus in the
  compose stack). Metrics of the database are the same on every instance and cost one query per
  scrape and instance. No tracing (see [Observability](#observability)).
- The load test runs the clients, both servers and the database on one machine: its numbers show
  the behaviour under failures and the shape of the latency, not the capacity of a production
  deployment, and they vary with what else the machine does. The clients run on worker threads
  that stay far from busy, so the figures are the system's; latency is still reported rather than
  asserted, since an objective needs the servers and the database on hardware of their own.
- Offline client (see [3.3.3](#offline-first-client-333) and [3.3.7](#schema-evolution-337)): it
  needs IndexedDB, Web Locks and BroadcastChannel (secure contexts); signing out with unsynced
  changes discards them after a confirmation; signing in again with a new token reopens the database
  in every tab of the user, and what was typed into a form there and not saved yet is lost (what was
  saved stays queued): keeping it would take swapping the token inside a running client instead of
  reopening it; the original client, which sends no protocol version, cannot understand "update
  required". Every deletion keeps a tombstone for good.
- Log lifecycle (see [3.3.6](#change-log-lifecycle-336)): a snapshot must finish within the
  retention; a
  rejection's reason is lost after `MUTATION_RESULT_RETENTION_SECONDS` (its code is kept); push p95 rises by up to
  about 5 ms while the GC collects a large backlog; partitioning the log is the documented way once
  it outgrows the database server's memory; the original server's instances must be stopped before
  the migrations run; holes the original GC left inside the kept log cannot be told apart from versions rolled back under the old sequence,
  so the migration cannot reset the clients they affect.
- A session waiting for a lock does not notice that its client process died; it ends when it gets
  the lock or its `lock_timeout` expires, so a crash leaves no trace either way.
- The OpenAPI document is 3.0 (`@nestjs/swagger` 8, the last version for NestJS 10).
