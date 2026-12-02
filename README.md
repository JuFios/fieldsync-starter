# FieldSync

An offline-first field-service platform: technicians open and update service tickets (and the parts
used) without connectivity; changes sync to an authoritative Postgres-backed server.

- [Overview](#overview)
- [Running](#running)
- [Configuration](#configuration)
- [Architecture & data flow](#architecture--data-flow)
- [Guarantees](#guarantees)
- [How the claims are checked](#how-the-claims-are-checked)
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
| `apps/server` | NestJS API: push, pull, snapshot, SSE stream, change-log GC; TypeORM for the pool, transactions and migrations, SQL queries |
| `apps/web` | Next.js (App Router) UI, served as a static export with a service worker |
| `packages/sim` | The deterministic simulation engine: scenarios, faulty network, virtual clock, oracle |
| `packages/test-kit` | Test helpers shared by the suites: `knownDefect` and its Jest reporter |
| `e2e` | Playwright end-to-end tests against the production builds |
| `ops/prometheus` | Alerting rules and their unit tests |
| `scripts` | `docker-smoke.sh`, `scan-images.sh`, `sim-cli-smoke.sh`, `audit-starter-tests.sh` |

The server keeps the starter's layout: one NestJS application module (`app.module.ts`) and its
controllers, services and guards side by side in `apps/server/src`, the starter's files where they
were; `apps/server/src/database` holds the TypeORM data source and the migrations.

Protocol in brief:

1. The client queues named mutations with a per-client monotonic id and applies them optimistically.
2. `POST /sync/push` sends the queue; the server applies each mutation in its own transaction.
3. `GET /sync/pull?cursor=N&clientId=…` returns changes with `version > N` of the accessible sites;
   a cursor below the collected part of the log is answered 410 `RESET_REQUIRED`.
4. `GET /sync/snapshot` returns the live state page by page; a new or reset client starts from it
   and then pulls the log from its watermark.
5. `GET /sync/stream` (SSE) emits `poke` events so clients pull promptly, and heartbeats.
6. Every request names its protocol version (`FieldSync-Protocol`); an outdated client is told to
   update.
7. In the browser the client keeps its whole state (queue included) in IndexedDB, one database per
   user; one tab per user talks to the server, the others follow it.

## Running

Requirements: Node 24.11 or newer within 24.x (`.nvmrc`), npm 11, Docker.

### With Docker

```bash
docker compose up --build
```

This starts Postgres, runs the migrations once (`migrate` service), then the API on
<http://localhost:3001> and the web app on <http://localhost:3000>; each service waits for the
previous one. Settings and host ports come from the environment or a root `.env` (see
`.env.example`); ports are published on `127.0.0.1` unless `BIND_ADDRESS` says otherwise. Postgres
data lives in the `postgres-data` volume (`docker compose down -v` removes it).

Demo tokens (`SEED_DEMO=true`, the compose default): `admin-token` (all sites), `tech-a-token`
(North Plant), `tech-b-token` (South Plant). Every start of the server adds the demo sites, users and
their access again where they are missing: access revoked from a demo user lasts until the next start.

Images are multi-stage `npm ci` builds. The server runs as `node` with production dependencies only;
the web image is the static export served by `nginx-unprivileged` (no Next.js server runs). Both
have healthchecks; `.dockerignore` keeps local `.env` files out (`scripts/docker-smoke.sh` plants
canary `.env` files and checks it).

### Locally

```bash
npm ci
docker compose up -d postgres
cp apps/server/.env.example apps/server/.env
npm run build
npm run migrate
npm start -w @fieldsync/server
```

and in a second terminal, since the server keeps running in the first:

```bash
npm run dev -w @fieldsync/web
```

The development server has no service worker, so the app does not open offline there; the e2e tests
and the Docker image serve the production export.

The server refuses to start while migrations are pending. `npm run migrate -- --revert` reverts the
last applied migration (one per run; `--help` lists the options); in Docker: `docker compose stop
server && docker compose run --rm migrate node apps/server/dist/database/migrate.js --revert`. To
roll back a release, revert its migrations with its own build, then start the previous one. What a
revert costs is in the migration's decision record: reverting the change-log floor needs every
client to reload ([3.3.6](#change-log-lifecycle-336)), reverting the token hashes signs every user
out ([Token storage](#token-storage)).

With `API_DOCS_ENABLED=true` the API is described at <http://localhost:3001/docs> (Swagger UI) and
`/docs-json`. Every route except `/health`, `/health/live` and `/health/ready` needs `Authorization:
Bearer <token>` and the `FieldSync-Protocol` header.

### Checks and tests

| Command | What it runs | Needs |
|---|---|---|
| `npm run lint` | ESLint with type information for every package; warnings fail | |
| `npm run format:check` | Prettier check (`npm run format` applies it); Markdown is formatted by hand | |
| `npm run typecheck` | `tsc --noEmit` for sync-core, test-kit, sim, server, web and e2e | |
| `npm run test:unit` | Unit tests of every package (web: React Testing Library with a real client on memory storage; server: services in the Nest testing module) | |
| `npm run test:integration` | Server tests on a real Postgres | `DATABASE_URL` |
| `npm run test:sim` | The simulation corpus against the real server on Postgres | `DATABASE_URL` |
| `npm run test:bench` | Push throughput through the log's head (16 clients, 2000 mutations); checks each is applied once, prints throughput and latency | `DATABASE_URL` |
| `npm run sim -- --help` | Local simulation search with shrinking | `DATABASE_URL` |
| `npm run load` | Load scenario: 250 clients, two server instances, failures, convergence check (`-- --profile smoke`: 200 clients, as in CI) | `DATABASE_URL` |
| `npm test` | Unit, integration and simulation tests; database suites are skipped with a notice without `DATABASE_URL` | |
| `npm run test:e2e` | Playwright (Chromium) against the production builds, the web app in the nginx image | `npm run build`, `DATABASE_URL`, `npx playwright install chromium`, Docker |
| `scripts/docker-smoke.sh` | Builds the images, checks non-root, no `.env` files, limits, restart policies, starts the stack | Docker |
| `scripts/scan-images.sh IMAGE...` | Known vulnerabilities of the images (Trivy, report only) | Docker |
| `scripts/audit-starter-tests.sh` | Reproduces the audit of the rewritten starter tests (see [Changes to starter tests](#changes-to-starter-tests)) | `DATABASE_URL`, full git history, Node 20 (both audited versions pin it) |

`DATABASE_URL` names a maintenance database, e.g.
`postgres://fieldsync:fieldsync@localhost:5432/fieldsync` after `docker compose up -d postgres`.
Integration tests never touch its data: global setup migrates a template database once, and every
test file gets its own clone (`CREATE DATABASE … TEMPLATE`), so files are isolated in any worker.
The server under test is the real application module (`Test.createTestingModule`, supertest);
fixtures write straight to the database. With `REQUIRE_DB=1` (set in CI) a missing `DATABASE_URL`
fails the run instead of skipping. E2e tests recreate a dedicated database (`E2E_DATABASE`, its name
must end with `_e2e`) and serve the web export with the image's nginx configuration; the web bundle
has `NEXT_PUBLIC_API_URL` compiled in (default `http://localhost:3001`).

A defect reproduced before the change that fixes it is tracked with `knownDefect({ id, owner, reason
}, name, body)` from `@fieldsync/test-kit`: the body asserts the correct behaviour, the test passes
only while it fails with an assertion error, and a body that passes fails with "defect F-NN appears
fixed - flip it". No known defect is open.

CI installs from the committed lockfile with `npm ci` and runs, as separate jobs: static checks with
unit tests, build and alerting rules (`promtool`); the Postgres 16 suites (`REQUIRE_DB=1`) with the
simulation corpus, the push benchmark and the smoke load profile; the simulation command on Linux,
macOS and Windows; e2e; the Docker check.

## Configuration

The server reads its settings once at startup into `AppConfig` (`config.ts`), a provider of the
application module, and validates all of them before any module is built; an invalid value stops it
with a list of every problem:

```
Invalid configuration:
  - PORT must be an integer from 1 to 65535 (got "x")
  - GC_INTERVAL_MS must be an integer from 1000 to 2147483647 (got "1h")
```

Values come from the environment, then from `.env` in the working directory (`apps/server/.env`);
the environment wins, blank values count as unset, only the variables below are read from `.env`.
`npm run migrate` uses the same rules. `DATABASE_URL` is a secret and never logged.

| Server variable | Default | Valid values | Meaning |
|---|---|---|---|
| `PORT` | `3001` | 1–65535 | HTTP port of the API |
| `DATABASE_URL` | required | `postgres://` or `postgresql://` URL | Connection; every connection setting (TLS included) belongs in it |
| `DB_POOL_MAX` | `20` | 1–1000 | Connections in the server's pool |
| `DB_LOCK_TIMEOUT_MS` | `2000` | 1–600000 | `lock_timeout`: a writer that waits longer gets 503 with `Retry-After`; `migrate` uses it too |
| `DB_STATEMENT_TIMEOUT_MS` | `15000` | 1–3600000 | `statement_timeout` of server connections (not of `migrate`, whose index builds may run long) |
| `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` | `10000` | 1–3600000 | Postgres ends a session idle in a transaction this long, freeing its locks |
| `SEED_DEMO` | `false` | `true`, `false` | Demo sites, users and well-known tokens (development only; logs a warning) |
| `CHANGELOG_RETENTION_SECONDS` | `604800` | 3600–2147483647 | Log entries older than this are collected; a cursor behind them gets 410 and the client reloads |
| `MUTATION_RESULT_RETENTION_SECONDS` | 2 × log retention, ≥ `1209600` | 3600–2147483647, ≥ log retention | How long a rejection keeps its reason (its code is kept for good) |
| `GC_BATCH_SIZE` | `5000` | 100–100000 | Most log entries one GC transaction removes |
| `GC_INTERVAL_MS` | `3600000` | 1000–2147483647 | How often the GC runs |
| `STREAM_HEARTBEAT_MS` | `15000` | 1000–60000 | Heartbeat of an idle stream; clients reopen a stream silent for three intervals |
| `STREAMS_PER_USER` | `5` | 1–100 | Open streams per user and instance; one more is answered 429 |
| `THROTTLE_IP_PER_MINUTE` | `1200` | 1–1000000 | Requests per client address, counted before the token is checked |
| `THROTTLE_WRITE_PER_SECOND`, `…_PER_MINUTE` | `20`, `600` | 1–100000, 1–1000000 | Writes per user |
| `THROTTLE_READ_PER_SECOND`, `…_PER_MINUTE` | `50`, `3000` | 1–100000, 1–1000000 | Reads (pull, snapshot, `/me`) per user |
| `THROTTLE_STREAM_PER_MINUTE` | `10` | 1–100000 | Stream connections per user |
| `TRUST_PROXY` | `false` | hops 1–10, or addresses/subnets | Which proxies may name the client address (Express `trust proxy`) |
| `CORS_ORIGINS` | `http://localhost:3000` | comma-separated origins | Browser origins allowed to read answers |
| `JSON_BODY_LIMIT_BYTES` | `2097152` | 1048576–67108864 | Largest JSON body; never below the client's 1 MiB push body |
| `API_DOCS_ENABLED` | `false` | `true`, `false` | Serve Swagger UI and the OpenAPI document without a token |
| `LOG_LEVEL` | `info` | pino levels, `silent` | Lowest level written to the JSON log |
| `METRICS_PORT` | `9464` | 0–65535, not `PORT` | Port of `GET /metrics`, apart from the API |
| `METRICS_HOST` | `127.0.0.1` | address or host name | Address the metrics endpoint listens on |
| `LISTEN_HEALTHCHECK_MS` | `10000` | 1000–60000 | How often the listening connection is checked with a query |

The database timeouts are session settings of each pool connection, not of the whole database, as
PostgreSQL advises. A migration that does not get its lock in time fails with `canceling statement
due to lock timeout` and is not recorded: find the blocking transaction (`pg_blocking_pids()`) and
run `npm run migrate` again; every migration may be rerun after a failure part way.

The request-limit defaults let a client offline for weeks push 2000 queued mutations and read a
large snapshot without a 429 (`rate-limit.spec.ts`). Compose variables, with defaults, are in the
root `.env.example`; every service has CPU and memory limits. The web app's one setting,
`NEXT_PUBLIC_API_URL`, is compiled into the bundle and its CSP `connect-src`.

## Architecture & data flow

One Postgres database holds the state and is the only shared component: any number of server
instances serve any client (request limits are per instance, see [Rate limiting](#rate-limiting)).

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

The path of one change, with the transaction boundaries and where it can fail:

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
| 1 | The tab closes or the device loses power | The mutation is in IndexedDB once `mutate` resolved; the next start pushes it |
| 2, 4 | The request or its answer is lost, duplicated or cut | The client sends the batch again; a copy is answered with the original result |
| 3 | The process dies, the connection drops, a lock wait times out | The transaction rolls back whole: no row, log entry, result or notification remains (`process-crash.spec.ts`); a transient failure is answered 503 with `Retry-After` |
| 3 | The mutator refuses | The rejection is recorded in its place in the order and the queue moves on |
| 5 | B is not listening (connection dropped, failover) | B is not ready; once it listens again it pokes all its streams (`two-instances.spec.ts`) |
| 6 | The stream breaks or stays silent | The client reopens it with backoff; `ready` makes it pull |
| 7 | The cursor is below the collected log, or ahead of the head after a restore | 410 `RESET_REQUIRED`: the client reloads from a snapshot |
| 8 | The tab dies while storing | Base, cursor and queue are written in one IndexedDB transaction |

Pokes carry no data and correctness never depends on them. The log head is a single row taken as the
last statement of every mutation, so writes serialize for the tail of each transaction.

## Guarantees

| Subject | Guarantee | Conditions | Evidence |
|---|---|---|---|
| **Order of changes** | Versions become visible in commit order without gaps: a reader that has seen *v* has seen every change up to *v*. A client applies changes in version order | Writers at READ COMMITTED (the server's) | `commit-order.spec.ts`, `pull-snapshot.spec.ts` |
| **Delivery of changes** | **At least once and complete**: every change of an accessible site reaches the client by pull after any number of lost or repeated requests; applying one twice is harmless (rows are replaced by key) | Cursor at or above the log floor; otherwise 410 and a snapshot, which with the log after its watermark gives the same state | `log-compaction.spec.ts`, `snapshot.spec.ts`, simulation convergence |
| **Notifications (pokes)** | **At most once, best effort**: sent only after commit, in commit order, to every instance's streams; may be lost | Covered by `ready` on every (re)connected stream and a poke to every stream once an instance listens again | `two-instances.spec.ts`, `stream.spec.ts`, load test |
| **Application of a mutation** | **Effectively once** (at-least-once sending + deduplication): applied at most once however many copies arrive, at once or later; every copy gets the original outcome; applied or rejected as a whole | The client keeps its queue and client id; outcomes are kept for `MUTATION_RESULT_RETENTION_SECONDS` (a rejection's code for good); a retired client id applies nothing new | `duplicates.spec.ts` (50 parallel copies), `client-ids.spec.ts`, `rejections.spec.ts`, `process-crash.spec.ts`, simulation |
| **Queue of a client** | No mutation `mutate` resolved for is lost; they reach the server in order; a rejected one does not block the rest | The browser does not evict persistent storage | sync-core `client.spec.ts`, `tabs.spec.ts`, `reload.spec.ts`; e2e `offline-client.spec.ts` |
| **Convergence** | Once queues drain and the network heals, every client holds exactly the server's rows of the sites its user can access | No mutation stays queued | simulation (6 profiles × 1000 runs), load test |
| **Access** | No answer, poke or client state carries data of a site the user cannot access; writes are checked against stored rows | A revocation reaches an open stream within a heartbeat | `access-matrix.spec.ts`, `stream-access.spec.ts`, simulation `access` |

## How the claims are checked

Every requirement of the task maps to tests that run in CI (`npm test` with `DATABASE_URL`, e2e)
unless marked otherwise. Test files are under `apps/server/test`, `packages/*/test`, `apps/web/test`
and `e2e`.

| Requirement (task) | Checked by |
|---|---|
| Each starter defect: red before the fix, green after (3.2) | The test named in its [Found issues](#found-issues) entry; the commits listed there (test first, fix second) |
| Vacuous starter tests (3.2, category 10) | `scripts/audit-starter-tests.sh`: breaks the behaviour, the starter test stays green, the replacement fails |
| Delivery in an order independent of commit order (3.3.1) | `commit-order.spec.ts` (two connections commit out of order; 16 writers + 4 readers stress test) |
| Idempotency under retries and parallel copies (3.3.1) | `duplicates.spec.ts`, `client-ids.spec.ts`, `process-crash.spec.ts` (SIGKILL mid-mutation) |
| Rejection in a batch does not block the queue, client learns why (3.3.1) | `rejections.spec.ts`, sync-core `client.spec.ts`, simulation `lost-rejection` property |
| Deterministic simulation, reproducible by seed (3.3.2) | `npm run test:sim` (corpus), `detection.spec.ts` (putting a defect back fails it), `packages/sim/test` |
| Queue survives reload; tabs; backoff with jitter; status indicator (3.3.3) | `idb-storage.spec.ts`, `tabs.spec.ts`, `backoff.spec.ts`, `reload.spec.ts`, `stream.spec.ts`, `versioning.spec.ts` and `status.property.spec.ts` (indicator); e2e `offline-client.spec.ts` |
| Partial replication on every path; revocation; moved ticket; writes checked on stored rows (3.3.4) | `access-matrix.spec.ts`, `foreign-writes.property.spec.ts`, `write-access.spec.ts`, `pull-access.spec.ts`, `stream-access.spec.ts`, `move-ticket.spec.ts`; e2e `site-access.spec.ts` |
| Field merge, commutative quantities, state machine (3.3.5) | `mutators.spec.ts`, `merge.spec.ts`, `determinism.spec.ts`; web rejection panel tests |
| Compaction, reset signal, snapshot, client offline past retention (3.3.6) | `log-compaction.spec.ts`, `snapshot.spec.ts`, `gc-concurrency.spec.ts`, simulation `compact` + `away` |
| Protocol and local schema versioning (3.3.7) | `protocol-version.spec.ts`, `versioning.spec.ts`, `idb-storage.spec.ts` (upgrades); e2e schema tests |
| Logs with `clientId` + `mutationId`, metrics, no secrets in logs (3.3.8, 4) | `push-log-context.spec.ts`, `metrics.spec.ts`, `secrets-in-logs.spec.ts`; alert rules with `promtool` |
| Offline list and card, rejections UI, no subscription leaks, states (3.3.9) | Web unit tests; e2e `offline-shell.spec.ts`, `app-update.spec.ts` |
| No partial state after a crash (4) | `process-crash.spec.ts`, `connection-loss.spec.ts`, `transactions.spec.ts` |
| Indexes used (5) | `indexes.spec.ts` (plans on 200 000 log entries after `ANALYZE`) |
| ≥ 200 clients with disconnections (6) | `npm run load -- --profile smoke` in CI (fails on divergence or unexpected errors); full numbers below |

## Decision records

The seven decisions the task asks for, in one line each; the records below give the options and the
reasons.

| Task | Decision | Main reason | What it costs |
|---|---|---|---|
| [3.3.1](#protocol-correctness-331) | Versions from a one-row log head taken last in each transaction; every outcome stored per mutation | Readers need nothing special, and a copy gets the original answer | Writes serialize at the end of each transaction |
| [3.3.2](#deterministic-simulation-332) | The real client and server in one process, on fast-check, with a virtual clock | It tests the code that ships, and a seed replays it | One request at a time: races are tested separately |
| [3.3.3](#offline-first-client-333) | IndexedDB per user; one leading tab (Web Locks) syncs for all | State and queue change in one transaction; tabs cannot split the queue | Needs a secure context and these browser APIs |
| [3.3.4](#partial-replication-and-access-334) | Every answer lists the user's sites; writes are checked on stored rows inside the transaction | Works for clients that were offline, with nothing stored per client | The list is in every page |
| [3.3.5](#merge-semantics-335) | Per-field edits with the value the user saw; deltas for quantities; a state machine | Different fields merge, and no edit is lost silently | Two edits of one field always conflict |
| [3.3.6](#change-log-lifecycle-336) | Remove a prefix of the log, remember its floor, answer 410, reload from a snapshot | A stale client always learns that it is stale | A reset client downloads its whole state |
| [3.3.7](#schema-evolution-337) | A protocol version in a header; IndexedDB upgrade steps that keep the queue | An outdated app is told to update instead of retrying for ever | The starter client cannot read that answer |

### Protocol correctness (3.3.1)

**Context.** The starter gave a change its version from a `bigserial` at insert time, so a
transaction that committed late published a version below a reader's cursor (F-25); it read the
client's last mutation id outside the transaction, so parallel copies all applied (F-26); a rejected
mutation failed the whole push with 500 (F-23).

**Options for the order of changes.** (1) Keep the sequence and let readers stop below the oldest
running transaction (`pg_snapshot_xmin`): writers stay parallel, but every pull computes a horizon,
a long transaction delays everyone, and versions keep gaps. (2) A one-row counter `log_head` that
each writing transaction increments as its last statement, holding the row until commit: versions in
commit order without gaps, readers need nothing special. (3) An advisory lock around each writing
transaction: same order, but writers serialize for their whole duration. (4) A separate sequencer
(logical decoding, outbox): parallel, but another moving part and a delay.

**Decision: option 2.** A transaction locks the client row, then the entity rows by key (a ticket
before its parts), and increments `log_head` in the statement that appends to the log, stamps the
entities and records the result, so the head is held only from that statement to the commit. One
lock order means no deadlocks (`lock-order.spec.ts`). The cost, measured with `npm run test:bench`
(16 clients, 2000 one-mutation pushes, local Postgres 16, three runs): 548–579 mutations/s and p95
53–54 ms on Node 24, against about 890/s and 25 ms for the starter server, measured on Node 20. That
is what the ordering, the stored results and the checks on stored rows cost together. CI runs the
benchmark for correctness only. The load test puts 80 mutations/s from 250 clients through two
instances.

**Idempotency.** Each mutation is its own transaction and starts with `SELECT … FOR UPDATE` on the
client row (created by `INSERT … ON CONFLICT DO NOTHING` on first use), so copies queue up and the
second sees the first one's result. `mutation_results` keeps every outcome: a copy of an applied
mutation is answered `duplicate` with its version, a copy of a rejected one with the same rejection.
A copy that waits longer than `DB_LOCK_TIMEOUT_MS` applies nothing and gets 503. Push stays READ
COMMITTED: under REPEATABLE READ two copies of a new client's first mutation fail with 40001.

**Rejections.** The mutator runs in a savepoint. `MutationRejected` rolls back to it and the
rejection (`code`, `message`, `details`) is recorded like an application: the last mutation id moves
on and the mutations behind it apply. Any other mutator error is rejected as `INTERNAL` and logged
with its stack. Transient database errors (SQLSTATE classes 08, 40, 53, 57, 55P03, 25P03) apply
nothing and answer 503 with `Retry-After`. A gap in mutation ids answers 409
`MUTATION_OUT_OF_ORDER`. Every error is a problem document (RFC 9457) with a stable `code`.

**Requests.** `PushRequestDto` and `PullQueryDto` are validated by the global `ValidationPipe`:
decimal integers up to 2^53 − 1, pages of 1–500 changes, UUID client ids. Mutator arguments are left
to the shared mutators, so one bad argument rejects its own mutation, not the batch; mutators are
looked up with `Object.hasOwn`, so `__proto__` is `UNKNOWN_MUTATOR`. The client splits its queue
into bodies of at most 100 mutations and 1 MiB (`MAX_PUSH_BODY_BYTES`); the server's body limit is
never below that (`body-limit.spec.ts`, `push-batches.spec.ts`).

**Pull.** One `REPEATABLE READ READ ONLY` transaction reads the head, at most `limit` changes up to
it, and the client's last mutation id, all from one snapshot. The client drops an applied mutation
only once its cursor reaches the version of its change, so nothing flickers away (F-30).

**Limitations.** Writes serialize on the head for the last statement of each mutation, which bounds
write throughput per database. A 409 means the client lost mutations the server misses; the client
then retires its id and continues under a new one (see [3.3.3](#offline-first-client-333)).

### Deterministic simulation (3.3.2)

**Options.** (1) A model of the server in memory driven by a property-testing library: fast, but it
proves the model, not the server that ships. (2) Real clients and server with real concurrency and
timers: realistic, but failures depend on timing and cannot be replayed from a seed. (3) The real
`SyncClient` with the production `HttpTransport` and the real NestJS application on a real Postgres
in one process, with network, time and event order controlled by the test.

**Decision: option 3**, on fast-check's model-based testing rather than an engine of our own:

- **Scenarios:** the fault phase is a list of commands (`fc.commands`) run by `fc.asyncModelRun`;
  randomness is fast-check's, driven by the seed; ids and fixtures are derived from positions.
- **Shrinking:** fast-check shrinks a failing scenario within a time limit; a failure replays
  exactly from its seed, path and `replayPath`.
- **Time:** one virtual clock (`@sinonjs/fake-timers`, no global replaced) shared by clients and
  server (the `Clock` provider); each client's clock may be skewed.
- **Order:** one step at a time; requests reach the server one at a time.
- **Network:** a `fetch` given to the production `HttpTransport`, handing requests to the
  initialised app through supertest, so serialisation and status handling are production code.
- **Data:** every run starts from `TRUNCATE … RESTART IDENTITY`; rows are compared as JSON with
  sorted keys.

Convergence also needs client and server to run a mutator on the same input: the shared mutators
validate ids as UUIDs and reject text Postgres cannot store (NUL, unpaired surrogates) with
`BAD_ARGS`, and `mutate` queues a JSON round trip of the arguments, which is what the server gets.
`fc.scheduler` is not used: the order of events here is the network's and the timers', and as
explicit commands fast-check can shrink them. Results, seeds and limits: [Simulation](#simulation).

### Offline-first client (3.3.3)

**Context.** The starter client kept rows and cursor in `localStorage` and the queue in memory
(F-10), allocated mutation ids in memory so two tabs reused them (F-11), had no request timeout,
lost notifications that came during a sync (F-39), retried every 5 s, and was never closed by the
web app (F-37).

**Storage.** IndexedDB through `idb`, one database per user (named after a SHA-256 of the token),
stores `meta`, `base` (server rows), `pending` (queue) and `rejections`. Every change of the state
is one transaction; queue writes use `durability: 'strict'`. A mutation gets its id in the
transaction that queues it and is shown only once stored, so what the user sees survives a reload. A
write the storage refuses (full quota) is reported as `STORAGE` with the status `error`, never as
synced.

| Point a page can close at | After the reload |
|---|---|
| before a mutation's transaction commits | not queued and never shown |
| after it, before the push | the queue sends it |
| push sent, no answer stored | sent again; the server answers `duplicate` with the version |
| a pull page received, not stored | pulled again with the same cursor |
| in the middle of a snapshot | the previous state stays; a new snapshot; the queue is kept |
| after a 409, before the old id is retired | the stored intent retires it at the next sync |
| after signing out, before the database is deleted | nobody is signed in: the start deletes every FieldSync database |

**Tabs.** The tab holding a Web Lock named after the user's database leads: it pushes, pulls and
keeps the stream; the browser passes the lock on when the tab closes or crashes. Other tabs queue in
the database and learn through a BroadcastChannel (messages carry no data). The leader reads the
queue right before each push, so a mutation another tab queued never leaves a gap. A tab that can no
longer sync (told to update, or a newer queue format) gives up the lead.

**Network.** Requests time out after 30 s on the client's clock. Retries use exponential backoff
with full jitter (ceiling from 1 s doubling to 60 s; AWS "Exponential Backoff And Jitter"), never
sooner than `Retry-After`, reset after success; the web app syncs at once on `online`. The stream is
read over `fetch` with `eventsource-parser`, so it carries the token and protocol version in
headers; a stream silent for three heartbeats is reopened with backoff. A sync asked for while one
runs makes one more run after it, so a poke is never dropped (`pokes.spec.ts`).

**Status.** `indicator`: `synced`, `pending`, `offline`, `rejected` (until dismissed), plus
`connecting` (nothing queued, but no sync has succeeded since the page started, the lead passed to
another tab or the client was offline), `loading`, `error` (storage), `update-required` and
`unauthorized`. A 401 or 403 is not shown as offline: the client keeps its queue, stops making
requests, and the web app offers to sign in again with a new token, which keeps the queue if the
token belongs to the same user. An open page that does nothing notices a lost server too: when the
stream ends or cannot be opened, or the browser reports that it is offline, the client syncs, and a
sync without an answer shows `offline`, which stays until the server answers. A connection that
hangs without closing is noticed when the stream has been silent for three heartbeats and the sync
has timed out (about 75 s with the defaults). A property test moves tabs and a server that stops,
hangs and returns through random scenarios and checks these limits every second
(`status.property.spec.ts`). While no stream can be opened although syncs succeed, a hang is noticed
at the next attempt to open one, which can take about two minutes.

**Users of one browser.** With a database per user, the next user neither sees the previous one's
rows nor pushes under their client id. Signing out, confirmed when changes are unsynced, deletes
every FieldSync database; other tabs close and show the sign-in form (e2e `user-switch.spec.ts`).

**Recovery from a 409.** The client stores the intent, retires its id (`DELETE
/sync/clients/:clientId`; from then on 410 `CLIENT_RETIRED` for new mutations, while copies of
handled ones still get their results), learns the outcomes of the mutations the server handled, and
continues under a new id with the rest renumbered from 1.

**Options considered.** `localStorage` (synchronous, small, no transactions); a client id per tab (a
closed tab's queue is stranded); a SharedWorker owning the queue (missing on older Safari and Chrome
for Android); the `eventsource` package (its reconnect timer runs outside the client's clock).

**Limitations.** IndexedDB, Web Locks and BroadcastChannel are required (secure contexts); some
private modes lack IndexedDB and the app says so. The app asks for persistent storage; a browser
that refuses may evict the data under storage pressure.

Two gaps are accepted. A sign-in in another tab within the few milliseconds between the sign-out's
check and its deletion loses that session's database; its token stays stored, so the next load signs
in again. And the recovery from a 409 is safe only while every instance knows retired ids, so
instances of the starter server are stopped before this one starts
([3.3.6](#change-log-lifecycle-336)).

### Partial replication and access (3.3.4)

**Context.** The starter filtered pull by site only from cursor 0 (F-07), checked writes against the
`siteId` the client sent (F-08), took any client id with any token (F-33) and accepted the token in
the stream URL (F-41). Access could not be revoked from a client and a ticket could not change site.

**Where access is decided.** `AccessService` gives a user's sites (admin: all; technician: the
assigned ones) through the caller's own transaction, so access and data come from one snapshot.

| Path | Check |
|---|---|
| Pull | Sites read in the page's snapshot; every change filtered by site; the page lists `sites` |
| Snapshot | The same per page; `?sites=` is intersected with access |
| Push | In the mutation's transaction, below every mutator (`BufferedTx`): a row of an inaccessible site reads as missing (`NOT_FOUND`, the same answer as for a row that does not exist); a write to an inaccessible site is `FORBIDDEN`; the client's `siteId` is ignored |
| Stream | Sites read when it opens; at every heartbeat token and sites are read again: an invalid token ends the stream, a change of sites sends a poke |
| `/me` | Sites from `AccessService` |
| Copies of handled mutations | A rejection's details may show row data; they are returned only while the user can still access every site involved, otherwise the code alone |
| Client ids | Bound to the first user; another user's push, pull or retire gets 403 `CLIENT_FORBIDDEN`, logged without the token |

The check is in the transaction, not a route guard: a guard sees the request, not the rows a mutator
reads and writes, and the task asks for the stored state.

**How a client learns of a revocation or a grant: options.** (1) *Stateless (chosen):* every pull
and snapshot page lists the user's sites; the client keeps the sites its rows cover and drops or
loads the difference. Nothing is stored on the server, a GET stays a read, and it works for clients
that were offline, several tabs and several instances; cost: the list in every page (about 37 KB for
an admin of 1000 sites). (2) A `client_sites` table: every pull writes, and the server's record can
disagree with the client's storage. (3) An event on the stream only: an offline client never learns.

**On the client.** A page that drops a site is stored in one transaction with the drop; a granted
site is loaded with `GET /sync/snapshot?sites=…` into a separate map and joins the state once the
cursor reaches its pages' head. Mutations queued for a revoked site are still sent: the server
decides, the queue is not blocked, and the user sees rejections.

**Moving a ticket.** `ticket.move { id, siteId, toSiteId }` moves a ticket with all its parts in one
mutation; the user needs access to both sites. A site change is logged as a deletion in the old site
and a write in the new one, so both sets of clients follow (`move-ticket.spec.ts`).

**Protocol.** Site lists, `?sites=`, `ticket.move`, `CLIENT_FORBIDDEN` and `TOO_MANY_REQUESTS` make
protocol version 2, the only one accepted.

**Limitations.** An open stream learns of a revocation within a heartbeat (its pokes carry no data
and the pull is filtered). A change of role or token takes effect on the next request or mutation.
Creating a row under an id another site holds is `ID_CONFLICT`: ids are client-chosen random UUIDs,
and without it a create could overwrite another site's row.

### Merge semantics (3.3.5)

**Context.** `ticket.update` always wrote title and description, so of two offline edits of
different fields the second undid the first (F-27). Deleting a ticket left its parts live. Status
and quantity were already relative (a `from` status, a delta), but conflicts were bare codes.

**Options for edits.** (1) Last writer wins per row: loses edits. (2) Last writer wins per field: of
two edits of one field one is lost silently. (3) A version per ticket: edits of different fields
conflict too. (4) Per-field patch with the value the user saw (`base`): different fields merge, an
edit of a field changed since is rejected with both values. (5) Text merging (OT, CRDT): out of
scope (task, section 9).

**Decision: option 4.** An edit carries only the changed fields with their `base` (`ticketEdit()` in
`sync-core`). The server applies it if the stored value is still the base, or already the typed
value; otherwise `FIELD_CONFLICT` with `current` and `yours` per field. Quantities are deltas, so
concurrent adjustments commute within 0–1000 (`NEGATIVE_QUANTITY`, `QUANTITY_TOO_LARGE` with the
stored value). A status change names its `from`: `STATUS_CONFLICT` carries the current status and
the transitions allowed from it, `INVALID_TRANSITION` the allowed ones; a change to where the ticket
already is is no conflict. No-op edits write nothing. Deleting a ticket deletes its parts in the
same transaction, so a concurrent part edit is `NOT_FOUND`. `part.add` under a taken id (a deleted
one included) is `ID_CONFLICT`.

The state machine:

| From | Allowed to |
|---|---|
| `open` | `in_progress`, `cancelled` |
| `in_progress` | `done`, `open`, `cancelled` |
| `done` | `open` |
| `cancelled` | — |

**User-facing outcome.** Every rejection is shown with the change, the reason and actions on the
current data (see [Frontend](#frontend-339)).

**Limitations.** Two edits of one field always conflict, even when text could be merged; the user
keeps one of the two values.

### Change-log lifecycle (3.3.6)

**Context.** The starter GC deleted entries older than the retention and told nobody (F-34): an old
cursor silently missed changes, a new client pulling from 0 missed entities whose history was gone,
and deleting by timestamp could remove a newer version and keep an older one.

**Options.** (1) Delete by age without a signal: loses changes. (2) Compact to the latest change per
entity: the log never shrinks below the entity count and every reader still pages from 0. (3)
Retention + floor + snapshot: remove a prefix older than the retention, record the highest removed
version (`log_floor`), answer cursors below it with a reset, serve the live state as a snapshot. (4)
Partitioning the log and dropping partitions: what PostgreSQL recommends for bulk deletes, but
worthwhile only for tables larger than memory, and it makes retention coarse.

**Decision: option 3, in batches.** The GC removes the next `GC_BATCH_SIZE` versions after the
floor, cut before the first change younger than the cutoff, deletes the results of the applied
mutations they cover and raises `log_floor`, in one transaction that first locks the floor row with
`SKIP LOCKED`, so a second GC (another instance) stops instead of waiting. On shutdown the GC stops
between batches. The GC runs every `GC_INTERVAL_MS` on a plain `setInterval`, as in the starter; a
tick that comes while a run is still going is skipped.

A pull with a cursor below the floor gets **410 Gone** `RESET_REQUIRED` with `details.floor` (RFC
9110 15.5.11: the history is gone for good; Google Calendar and Microsoft Graph signal a full resync
the same way), sent with `Cache-Control: no-store`. A cursor ahead of the head (a restored database)
gets the same answer.

`GET /sync/snapshot` returns live rows of the user's sites in key order, at most 500 per page
(keyset pagination, `entities_snapshot_idx`). The first page fixes the **watermark**, the log head
read in the same snapshot; after the last page the client pulls from the watermark. *Why it
converges:* every change after the watermark is in the log after it, in commit order and without
gaps, so pulling from the watermark ends every row at its last change, whatever pages read. The
client builds the new state in a separate map and switches to it at once. *No lease on the
watermark:* the floor only passes changes older than the retention, so it reaches the watermark only
if the snapshot took longer than the retention (at least an hour); such a snapshot gets 410 and
starts over. A lease table would make every GET write and let a client hold the log back forever.

**The client** without state, or answered `RESET_REQUIRED`, shows `loading` and reads the snapshot
and the tail. Its queue is kept: mutations the new state already contains leave it, the others are
replayed on top; an interrupted snapshot leaves the previous state in place.

**Tombstones and results.** Tombstones (key, site, version) are kept for good, so a deleted id is
never reused under a queued `ticket.delete`. Results of applied mutations go with their log entries.
Rejections keep their reason for `MUTATION_RESULT_RETENTION_SECONDS` and their code for good, so a
client reset after a week offline still learns why its mutations were refused.

**Measured** (`npm run test:bench`, local Postgres 16, three runs): one GC batch of 5000 versions
takes 12–13 ms; collecting a backlog of 200 000 entries took about 0.5 s while clients pushed, with
push p95 at 51–54 ms, the same as without the GC.

**Limitations.** A reset client downloads its whole state; a snapshot must finish within the
retention; tombstones and rejection codes grow with use. Partitioning is the next step once the log
outgrows the server's memory. Instances of the starter server must be stopped before the migrations
run (its GC deletes without raising the floor). Reverting the floor migration removes the floor, so
a revert needs every client to reload. Holes the starter GC left inside the kept log cannot be told
apart from versions rolled back under the old sequence, so the migration cannot reset the clients
they affect.

### Schema evolution (3.3.7)

**Protocol.** Every request carries `FieldSync-Protocol: <integer>`; the server accepts a range
(`SUPPORTED_PROTOCOL`, currently 2) and checks it before authentication on every sync route and the
stream. No header or a version below the range: **400** `CLIENT_UPDATE_REQUIRED` with `details: {
min, max }`; above it (a client updated before the server): 503 `SERVER_UPDATE_REQUIRED` with
`Retry-After`. Not 426, which RFC 9110 reserves for switching protocols on the connection. A client
told to update stores it, stops requesting, gives up the lead and shows `update-required`; its queue
waits for the updated app.

**Local schema.** IndexedDB versions with one upgrade step per version inside the upgrade
transaction (an interrupted upgrade leaves the old version). 0 → 1 creates the stores and takes
nothing from the starter's `localStorage` (shared by every user of the browser, so not attributable;
it held no queue), then removes those keys. 1 → 2 adds the sites the rows cover and clears the
cursor, so the client reloads a snapshot and keeps its queue. A tab holding the database open closes
it on `versionchange`; if an older tab blocks the upgrade, every waiting tab says to close it. An
app older than the data on the device does not touch it and asks to reload.

**Queued mutations** carry the format version of their arguments; a queue written by a newer app is
kept and not sent.

**Options considered.** URI versions (`/v1/sync/...`, Nest `enableVersioning`): routes per version,
no range, and an unknown version is a 404 rather than "update required". No versioning: an outdated
client retries forever.

**Limitations.** The starter client sends no version and cannot read the answer: it shows offline
until reloaded with the new app.

### Data access: TypeORM

**Context.** The starter used `pg` with a hand-written `BEGIN`/`COMMIT`/`ROLLBACK` helper and ran
the whole schema as `CREATE … IF NOT EXISTS` on every start: no schema versions, no way to evolve it
(needed for 3.3.6 and 3.3.7). A failed `ROLLBACK` hid the original error, and a dropped connection
had no `error` listener and ended the process. The task allows an ORM with a justification.

**Options.** (1) Keep `pg` and write a migration runner. (2) TypeORM as the connection, transaction
and migration layer, queries in SQL. (3) TypeORM with entities and repositories.

**Decision: option 2.** TypeORM gives versioned migrations with a table, a transaction per migration
with an opt-out (needed for `CREATE INDEX CONCURRENTLY`), `QueryRunner` transactions and savepoints,
and a pool that survives dropped connections. No entities: the protocol depends on exact SQL (row
locks, `ON CONFLICT`, `RETURNING`, savepoints, keyset pages), the index tests check those
statements' plans, and entities would describe the schema twice. `Db` creates the DataSource, opens
it once on startup (no retries: a server that cannot reach its database fails, and the process
manager restarts it) and closes it after the streams and the GC have stopped; `migrate` is a plain
script with a DataSource of its own, built from the same settings. On top: one result shape for raw
queries, `Db.tx` that never hides the original error and always releases (`transactions.spec.ts`),
connection error listeners (`connection-loss.spec.ts`), an advisory lock so two `migrate` runs never
apply the same migration, and a logger that never writes query parameters. The first migration is
the starter schema, idempotent, so it adopts a database created by the starter server. The HTTP
characterization tests written against the `pg` version passed unchanged after the switch.

**Limitations.** The `migrate` lock is a session-level advisory lock on a connection of its own, so
`migrate` must reach Postgres directly or through a pooler in session mode: behind transaction
pooling (PgBouncer's transaction mode) it protects nothing. A run waits at most 10 minutes for
another one and then fails naming the lock. TypeORM's `QueryFailedError` carries the failed query's
parameters (tokens, user data), so nothing may log a whole error object: the log keeps an allow-list
of an error's fields and redacts `parameters` (see [Logs](#logs)), and `migrate` prints messages
only. TypeORM is pinned to an exact version, because `Db.tx` relies on how it releases broken
connections, which the tests cover.

### Change notifications: SSE

**Options.** (1) Server-Sent Events. (2) WebSocket.

**Decision: SSE**, as in the starter. Notifications go one way (server → client) and carry no data;
everything the client sends goes through `POST /sync/push`. SSE is plain HTTP, so it passes proxies,
reuses the API's authentication, CORS and rate limits, and NestJS supports it with `@Sse()`.
WebSocket would add a gateway and adapter (`@nestjs/websockets`) and a second protocol for a channel
that never needs to go client → server.

**Authentication of the stream.** The browser's `EventSource` cannot send headers, so the starter
put the token in the URL (F-41), where it lands in history, proxy logs and `Referer`. Options: the
`Authorization` header with the stream read through `fetch` (chosen); a cookie (needs credentialed
CORS and CSRF protection); a short-lived ticket from a `POST` (an endpoint and server state for what
a header already does). Every route reads the token from the header only; an open stream re-checks
token and sites at every heartbeat; no log line carries a token (`secrets-in-logs.spec.ts`).

### Request pipeline

Authentication is a global guard: every route needs a bearer token unless marked `@Public()` (only
`/health`), so a new route cannot be left open by omission. A global `ValidationPipe` (`whitelist`,
`transform`) validates DTOs; a global filter answers every error as an RFC 9457 problem document.
Helmet sets security headers first (`Content-Security-Policy: default-src 'none'; frame-ancestors
'none'`, `nosniff`, HSTS); CORS answers only `CORS_ORIGINS` and exposes `Retry-After` and
`X-Request-Id`. Settings are validated with `class-validator`, the library already used by the DTOs
(Joi would add one more), keeping the starter's strict integer parsing (the starter's `Number(env)`
turned `GC_INTERVAL_MS=1h` into a GC every millisecond).

The server's infrastructure keeps the starter's plain approach on purpose: settings are a provider
of its own (`AppConfig`), `Db` owns the database pool and the GC runs on `setInterval`, rather than
`@nestjs/config`, `@nestjs/typeorm` and `@nestjs/schedule`, although the NestJS documentation
recommends `ConfigModule` for configuration. The task lists rewriting the provided code without
explicit need as a non-goal (§9), and the behaviour is the same either way: every setting validated
before startup, the `.env` rules, one connection attempt, the shutdown order.

### Rate limiting

`@nestjs/throttler` (the version for NestJS 10), its guard registered twice: before authentication
per client address (`THROTTLE_IP_PER_MINUTE`), so guessed tokens cannot drive token lookups; after
it per user and group of routes (writes, reads, stream connections), a one-second burst and a
one-minute window. Over a limit: 429 with a problem document and the standard `Retry-After`, which
the client uses as the lower bound of its backoff. Counts live in each instance's memory: the
documented shared storage is Redis, which the task rules out, so N instances allow up to N times the
limits.

### Token storage

Tokens are stored as SHA-256 hashes (`users.token_hash`, unique) and looked up by hash. Slow salted
hashes (OWASP Password Storage) are for guessable passwords; a token of at least 128 random bits is
not guessable, so bcrypt would add about 100 ms per request and rule out the index lookup.
Alternatives: an HMAC with a server secret (one more secret to rotate), Argon2id with an
`<id>.<secret>` format. The migration hashes existing tokens in place; reverting it cannot restore
them.

### Frontend (3.3.9)

**Context.** The starter web app rendered one page per ticket on the Next.js server
(`/tickets/[id]`), had no service worker, a site field that took a UUID, rejections as a line of
text and no loading, empty or error states; it opened only online.

**The card's address: `/tickets?id=…`, not `/tickets/[id]`.** The task asks for a card that works
fully offline (3.3.9), including the card of a ticket created offline, whose id only the browser
knows. A dynamic route needs a page per id: generated at build time (`generateStaticParams`, for ids
known then) or rendered by the Next.js server on request. Neither exists offline for a new id, with
a static export or with `next start`: opening `/tickets/<new id>` offline would need the service
worker to answer with another ticket's page and the page to read its id from the address instead of
its route parameters, behaviour Next.js does not document and an upgrade may change. A query
parameter is the supported form: one page, `/tickets`, for every ticket, read with `useSearchParams`
(in a `Suspense` boundary, as Next.js asks), which the service worker precaches once and serves for
any `?id=` (Serwist `ignoreURLParametersMatching`). Links of the starter's `/tickets/<id>` keep
working: nginx redirects them to `/tickets?id=<id>`, and the service worker does the same offline
(e2e `offline-shell.spec.ts`).

**Delivery: options.** (1) A static export (`output: 'export'`) served by nginx (chosen). (2) The
Next.js server (`next start`), as in the starter. Every page reads its data in the browser
(IndexedDB, then the API), so nothing needs a server. With the export no Next.js server code runs,
so the known vulnerabilities of the Next.js 14 server cannot be reached (see
[Limitations](#limitations--what-wed-do-differently)), and the CSP can allow the build's inline
scripts by hash, since every page is a file fixed at build time; with `next start` it would need a
nonce from middleware. The cost: nginx serves the files with OWASP's security headers, the CSP and
the cache headers, which the Next.js server would otherwise send, and a script computes the inline
script hashes after the build (`apps/web/scripts/csp-script-hashes.mjs`). The card's address does
not depend on this choice (above).

**Offline shell.** A Serwist service worker precaches the pages (`/`, `/tickets`, `/404`), the
payloads Next.js fetches between them, the icon and the build's hashed assets, nothing else: no API
answer is cached outside the user's IndexedDB. After the first visit the list and every card open
without a network, from a cold start too (e2e `offline-shell.spec.ts`). A new worker waits; the app
says a new version is ready and reloads into it when the user agrees, so no page runs two builds;
the queue is untouched (e2e `app-update.spec.ts`).

**States.** Signed out: starting, then the sign-in form. App level: storage unavailable, an older
schema open in another tab, data newer than the app, database closed by the browser, each with what
to do. List: loading, not on this device yet (and what loading waits for), empty, the tickets. Card:
none chosen, loading, not on this device (deleted, moved or access revoked), the ticket. Errors in
rendering show `error.tsx` / `global-error.tsx`, saying changes are kept. The status line shows the
indicator and the number of queued changes.

**Edits.** Only changed fields are sent with their `base`; a value the server would refuse (an empty
title, text Postgres cannot store, over the length limits shared with the mutators) is flagged next
to its field and kept as a draft. A ticket is created in a site picked by name (from `/me`, kept for
offline use).

**Rejected changes.** Every rejection is listed with the change, the reason and actions on the data
as it is now:

| Code | Explanation | Actions |
|---|---|---|
| `STATUS_CONFLICT` | Someone set the status first | each step allowed now; keep it |
| `INVALID_TRANSITION` | The state machine has no such step | each step allowed now; dismiss |
| `FIELD_CONFLICT` | Someone changed the same fields: both values shown | keep mine; keep current |
| `NEGATIVE_QUANTITY`, `QUANTITY_TOO_LARGE` | The quantity now, and the limit | take all / raise to the limit; dismiss |
| `NOT_FOUND` | Deleted, moved, or no longer in the user's sites | dismiss |
| `FORBIDDEN` | No access to the site | create the ticket in another site; dismiss |
| `ID_CONFLICT` | The id exists | create again under a new id; dismiss |
| `INTERNAL` | The server failed | try again; dismiss |
| `BAD_ARGS`, `UNKNOWN_MUTATOR` | Values or kind of change not accepted | dismiss |

An action queues a change that names the rejection and removes it in the same transaction, so it is
answered once even when two tabs show it.

**Subscriptions.** Components read the client through `useSyncExternalStore` with a stable
`subscribe`; tests count the client's listeners: one per component however often it renders, none
after unmounting, none on a replaced client.

**Limitations.** Building needs access to Google Fonts: `next/font/google` downloads Inter at build
time and serves it with the app (the browser never asks Google).

## Found issues

Defects of the starter code (`main`) in the ten categories of the task (3.2). An entry covers every
side of one defect. Ids are those used in commits and pull requests, so they are not consecutive.
Each entry names the commit that added its test and the one that fixed it.

| Id | Cat. | Issue |
|---|---|---|
| [F-25](#f-25-a-change-that-commits-after-a-later-one-is-never-delivered) | 1 | A change that commits after a later one is never delivered |
| [F-39](#f-39-a-notification-that-arrives-during-a-sync-is-lost) | 1 | A notification that arrives during a sync is lost |
| [F-26](#f-26-parallel-copies-of-one-mutation-are-applied-several-times) | 2 | Parallel copies of one mutation are applied several times |
| [F-23](#f-23-a-rejected-mutation-fails-the-whole-push-and-blocks-the-queue) | 3 | A rejected mutation fails the whole push and blocks the queue |
| [F-07](#f-07-incremental-pull-returns-other-sites-changes) | 4 | Incremental pull returns other sites' changes |
| [F-08](#f-08-write-access-is-checked-against-the-siteid-the-client-sends) | 4 | Write access is checked against the `siteId` the client sends |
| [F-33](#f-33-a-client-id-is-not-bound-to-its-user) | 4 | A client id is not bound to its user |
| [F-41](#f-41-the-stream-also-takes-the-token-from-its-url) | 4 | The stream also takes the token from its URL |
| [F-34](#f-34-the-change-log-gc-drops-changes-without-telling-anyone) | 5 | The GC drops changes without telling anyone |
| [F-35](#f-35-notification-streams-are-never-released-and-block-shutdown) | 6 | Notification streams are never released and block shutdown |
| [F-37](#f-37-the-web-app-never-closes-its-client-a-disposed-client-keeps-working) | 6 | The web app never closes its client; a disposed client keeps working |
| [F-19](#f-19-mutators-make-up-ids-and-read-the-clock) | 7 | Mutators make up ids and read the clock |
| [F-10](#f-10-pending-mutations-are-lost-on-reload) | 8 | Pending mutations are lost on reload |
| [F-11](#f-11-two-tabs-sharing-a-clientid-lose-each-others-mutations) | 8 | Two tabs sharing a `clientId` lose each other's mutations |
| [F-30](#f-30-an-interrupted-sync-loses-the-users-change) | 8 | An interrupted sync loses the user's change |
| [F-27](#f-27-an-edit-of-one-field-overwrites-another-clients-edit-of-the-other) | 9 | An edit of one field overwrites another client's edit of the other |
| [F-01–F-05](#f-01f-05-five-starter-tests-cannot-fail) | 10 | Five starter tests cannot fail when the behaviour they name is broken |

### F-25: a change that commits after a later one is never delivered

- **What.** A log version came from `bigserial` at insert, not at commit. A transaction that took
  version 5 and committed after the one that took 6 was invisible to a pull in between, which
  answered `nextCursor = 6`; version 5 was then skipped for good.
- **Why dangerous.** The client silently diverges until a full reload; any two concurrent pushes can
  cause it.
- **Reproduce.** `commit-order.spec.ts`, "delivers a change that commits after a change with a later
  position in the log" (the test holds a row so one create waits after taking its version).
- **Fix.** Versions come from the one-row `log_head`, taken in the last statement of each writing
  transaction and held until commit, so versions are assigned and visible in commit order without
  gaps ([3.3.1](#protocol-correctness-331)). The migration starts the head after the sequence's last
  value. A stress test (16 writers, 4 readers) sees every version once and in order.
- **Alternatives.** An advisory lock around each writing transaction; readers stopping below the
  oldest running writer (`pg_snapshot_xmin`).
- **Commits.** `4f9f4d9` (test), `4dd4f9e` (fix).

### F-39: a notification that arrives during a sync is lost

- **What.** `SyncClient.sync()` returned the running sync to every caller, so a poke that came after
  the running pull had read its page started nothing. The web app did not pull when its
  `EventSource` opened either, so a change committed while the stream was closed was missed too.
- **Why dangerous.** The client shows `idle` without another user's change until something else
  makes it sync; two writes shortly after one another are enough.
- **Reproduce.** `pokes.spec.ts`, "makes the client pull again once the running sync ends".
- **Fix.** A sync asked for while one runs makes one more run after it; the client also syncs on the
  stream's `ready` event, which every newly opened stream starts with (`stream.spec.ts` in
  sync-core).
- **Alternatives.** Pulling on a timer (a delay for everyone and load without changes); sending the
  changes in the poke (a second delivery path with its own order and access checks).
- **Commits.** `5643cea` (test), `2e2ebe2`, `037b0eb` (fix).

### F-26: parallel copies of one mutation are applied several times

- **What.** `PushService` read the client's last mutation id in a separate query, outside the
  mutation's transaction and without a lock; copies arriving together all applied. A copy after a
  rejection was answered `duplicate`, without the reason.
- **Why dangerous.** Retries are normal offline: of 50 copies of `part.adjust (+1)` about 20
  applied. A client whose first answer was lost never learns why its mutation was refused.
- **Reproduce.** `duplicates.spec.ts`: 50 parallel copies in each of 100 rounds; overlapping
  batches; parallel and retried copies of a rejected mutation.
- **Fix.** The transaction locks the client row first (`SELECT … FOR UPDATE`) and reads the id
  there; the mutator runs in a savepoint after the lock; every outcome is stored in
  `mutation_results` and a copy is answered with it.
- **Alternatives.** A unique key on `(client_id, mutation_id)` alone (the loser gets no reason); an
  advisory lock per client (outside the data, easy to miss on another path); SERIALIZABLE (a
  conflict becomes a retry of the whole transaction).
- **Commits.** `e5831da` (test), `9755602` (fix).

### F-23: a rejected mutation fails the whole push and blocks the queue

- **What.** The server did not catch `MutationRejected`: any rejection made the push answer 500 and
  the last mutation id stayed put. The client derived the next id as `lastMutationId +
  pending.length + 1`, so after a rejected mutation left the queue the next one reused its id.
- **Why dangerous.** A poison mutation: the client retries the batch forever, everything behind it
  waits, and the reason is never shown; a reused id is taken for a duplicate and dropped.
- **Reproduce.** `rejections.spec.ts`; `client-ids.spec.ts` ("tells the client that a create was
  rejected with ID_CONFLICT"); `client.spec.ts` ("never reuses a mutation id after the server
  rejects a mutation"); simulation signature `rejected-mutation-500`, seed 1.
- **Fix.** The mutator runs in a savepoint; a rejection rolls back to it and is recorded like an
  application, so the id advances and later mutations apply. The answer is `{ id, status:
  'rejected', code, message, details? }`. The client takes ids from a stored counter that only
  grows. The characterization test that pinned the 500 now expects the rejection.
- **Alternatives.** Rolling back the whole batch (one bad mutation still blocks the rest); recording
  the rejection in a second transaction (a retry could run in between); 4xx for the batch (the
  client cannot tell which mutation failed); random mutation ids (gaps and duplicates
  indistinguishable).
- **Commits.** `1a3c31e`, `34047d5`, `5120e40` (tests); `9df3a24`, `3c0b884`, `78ef268`, `0abb406`
  (fixes).

### F-07: incremental pull returns other sites' changes

- **What.** `PullService.pull` filtered by the user's sites only when `cursor` was 0.
- **Why dangerous.** After the first sync any technician receives and keeps every site's tickets.
- **Reproduce.** `pull-access.spec.ts`, "incremental pull returns only changes for sites the user
  can access"; simulation `foreign-site-rows`, seed 20261126 (`multi-site`, paths 0, 1, 2).
- **Fix.** Every page is filtered by the sites read in its snapshot and lists them, so the client
  also drops what it holds of other sites ([3.3.4](#partial-replication-and-access-334)).
- **Alternatives.** Filtering on the client: the data would still leave the server.
- **Commits.** `1bac9ad` (test), `fa7ffb0` (fix).

### F-08: write access is checked against the `siteId` the client sends

- **What.** `authorize` checked `mutation.args.siteId`, not the site of the row changed: with
  `siteId: North` a North technician could edit, change status of, delete, and add or adjust parts
  of a South ticket. Rejections also leaked data (`STATUS_CONFLICT` with the South ticket's status).
- **Why dangerous.** Any technician can change or delete every site's tickets knowing only an id.
- **Reproduce.** `write-access.spec.ts`: one test per mutator, and "answers a mutation of another
  site's ticket exactly like one of a ticket that does not exist".
- **Fix.** The check moved below the mutators into the transaction: a row of an inaccessible site
  reads as missing, a write to such a site is `FORBIDDEN`, the `siteId` argument is ignored;
  `authorize` is gone.
- **Alternatives.** A check in each mutator (every new mutator must remember it); a route guard (it
  sees the request, not the rows).
- **Commits.** `9edc67e`, `9549933` (tests), `4911186` (fix).

### F-33: a client id is not bound to its user

- **What.** The server accepted any client id with any token. Another user who knew a client id
  could push under it, so the owner's next mutation was answered `duplicate` and dropped; pull and
  an empty push revealed any client's last mutation id.
- **Why dangerous.** A user can make another user's changes disappear without anyone being told.
- **Reproduce.** `client-ownership.spec.ts` ("does not let another user's push take the next
  mutation id of the owner's client" and two more).
- **Fix.** Push (an empty one too), pull and retire under another user's client id get 403
  `CLIENT_FORBIDDEN` before anything is read or applied, logged without the token; the client
  continues under a new id.
- **Alternatives.** Client ids derived from the user (an id is needed before the first request,
  offline); 404 (the client must tell this case apart to take a new id).
- **Commits.** `b481bba`, `9549933`, `8ca1a3e` (tests); `e577dbf`, `be4db1e` (fix).

### F-41: the stream also takes the token from its URL

- **What.** The guard accepted `?token=` on `/sync/stream`, a second way to authenticate, and the
  web app used it because `EventSource` sends no headers.
- **Why dangerous.** A token that never expires lands in browser history, proxy logs and `Referer`.
- **Reproduce.** `token-in-url.spec.ts`, "does not open the event stream".
- **Fix.** Only the `Authorization` header is read on every route; the client reads the stream over
  `fetch` with the header ([Change notifications: SSE](#change-notifications-sse)).
- **Alternatives.** A cookie; a short-lived ticket for the URL.
- **Commits.** `9549933` (test), `67b553d` (fix).

### F-34: the change-log GC drops changes without telling anyone

- **What.** The GC deleted entries older than the retention with no marker of where the log now
  started: an old cursor got the remaining changes as if nothing were missing, a new client from 0
  got only entities with history left, and deleting by `created_at` (taken before commit) could
  remove a newer version and keep an older one.
- **Why dangerous.** A client offline longer than the retention (the field technician's case)
  silently never converges; a client installed after the first GC never sees older tickets.
- **Reproduce.** `log-compaction.spec.ts`: "brings a client that was offline longer than the
  retention up to date, queue included", "gives a client that starts after the GC every live entity
  of its sites", "removes only a prefix of the log, even when a later version carries an earlier
  timestamp".
- **Fix.** Prefix-by-version GC with `log_floor`, 410 `RESET_REQUIRED`, `GET /sync/snapshot` and the
  client's reload ([3.3.6](#change-log-lifecycle-336)). The migration starts the floor below the
  oldest kept entry, so clients of an already pruned database are reset.
- **Alternatives.** Compacting to the latest change per entity; partitioning; clients reloading on a
  timer (still loses changes between reloads).
- **Commits.** `54c3486` (test), `f17f51d` (fix).

### F-35: notification streams are never released and block shutdown

- **What.** `StreamService` added every stream's response to a set and never removed it; idle
  streams got no bytes; `app.close()` waited for open streams, which never end.
- **Why dangerous.** Every reload leaked a subscriber for the life of the process (memory, writes to
  dead sockets); proxies drop idle streams unnoticed; a deploy hangs until the process is killed,
  cutting requests in progress.
- **Reproduce.** `stream.spec.ts` over real HTTP: the count stays at 1 after the client leaves; 100
  connections and closes; no byte on an idle stream; "lets the application close while a stream is
  open".
- **Fix.** The stream is an `@Sse()` Observable whose teardown removes the subscriber; a `heartbeat`
  every `STREAM_HEARTBEAT_MS`; a client backed up for a whole interval is dropped. On shutdown all
  streams end and new ones are refused, then the HTTP server closes with `stoppable`: no new
  connections, and every request in progress is answered.
- **Alternatives.** Keeping `res.write` and cleaning up on `close` (bypasses the framework's SSE
  support); Nest's `forceCloseConnections` (destroys pushes mid-answer too); `http-terminator` (the
  same after a grace period, four more dependencies).
- **Commits.** `0da3a2d`, `cf610a7` (tests); `4fdea61`, `d1f61da` (fixes).

### F-37: the web app never closes its client; a disposed client keeps working

- **What.** The provider started a `SyncClient` and an `EventSource` per token and never stopped
  them; `dispose()` did not abort the request in flight, and a later answer was still stored.
- **Why dangerous.** After a token change the old client keeps retrying and writes the old user's
  state into shared storage; connections and timers leak.
- **Reproduce.** `dispose.spec.ts` (requests aborted, nothing written after `dispose()`); web
  `provider-cleanup.test.tsx` (client disposed and storage closed on unmount, on a late open, on
  sign-out in another tab, on another user's sign-in).
- **Fix.** Every request carries an abort signal tied to the client; a request ending after
  `dispose()` rejects. The provider's effect disposes the client and closes the storage in its
  cleanup; React strict mode in development exposes a missing cleanup at once.
- **Alternatives.** One client in a module variable (a token change still needs disposal); relying
  on page unload (does not cover a token change).
- **Commits.** `26d01b8` (test), `4e8aaac`, `e84f17b` (fix), `893f043` (tests of the provider).

### F-19: mutators make up ids and read the clock

- **What.** `ticket.create` called `crypto.randomUUID()` itself, so the client got a new id on every
  recomputation of its view and the server yet another; `createdAt`/`updatedAt` came from `new
  Date()` inside mutators, and the server mixed the Node and Postgres clocks.
- **Why dangerous.** An optimistic ticket changed id on every render: its link broke, edits and
  parts added before the first sync were `NOT_FOUND`, and it "jumped" after sync; client and server
  stored different times for one change.
- **Reproduce.** `mutators.spec.ts` ("creates the ticket under the id the client chose", "takes the
  timestamps … from the transaction"), `client.spec.ts`, `client-ids.spec.ts`,
  `server-clock.spec.ts`; `determinism.spec.ts` runs every mutator with `Math.random`, `Date` and
  `crypto` stubbed; `detection.spec.ts` shows the simulation failing with the old code put back.
- **Fix.** `ticket.create` takes a required client-generated UUID `id`; creates go through
  `MutatorTx.insert` (`INSERT … ON CONFLICT DO NOTHING RETURNING`), and a taken id (live, deleted or
  concurrent) is `ID_CONFLICT`. Time comes from `MutatorTx.now()`: the queue time on the client, one
  `Clock` reading per mutation on the server, also used for the log and the GC. An ESLint override
  forbids `Date`, `crypto`, timers and `Math.random()` in the mutators file.
- **Alternatives.** A temporary id mapped by the server (every later mutation naming it needs
  rewriting); catching 23505 (aborts the transaction); trusting the client's clock; Postgres `now()`
  (the mutator runs in Node too).
- **Commits.** `6d3bf48`, `b8479c4` (tests); `5120e40`, `7f88005`, `abafac7` (fixes).

### F-10: pending mutations are lost on reload

- **What.** The client persisted rows and cursor (`localStorage`) but not its queue, and kept
  rejections in memory only.
- **Why dangerous.** Offline work and the reasons of refusals disappear on reload, unnoticed.
- **Reproduce.** `client.spec.ts`, "keeps unsynced mutations across a reload" (an `it.todo` in the
  starter); `idb-storage.spec.ts`; e2e "keeps changes made without the server across a reload".
- **Fix.** The whole client state lives in IndexedDB (`IdbSyncStorage`), one transaction per change;
  a mutation is shown once stored ([3.3.3](#offline-first-client-333)).
- **Alternatives.** The queue in `localStorage` (no transactions, shared by tabs uncoordinated);
  writing on `beforeunload` (not guaranteed on crashes or killed mobile tabs).
- **Commits.** `f943f8d` (test), `373c2a8` (fix).

### F-11: two tabs sharing a `clientId` lose each other's mutations

- **What.** Tabs shared `clientId` and storage but allocated mutation ids in memory: both used id 1
  and the server dropped the second as a duplicate.
- **Why dangerous.** A user with two tabs loses changes without a message.
- **Reproduce.** `client.spec.ts`, "does not lose mutations when two tabs share one clientId" (an
  `it.todo` in the starter); `tabs.spec.ts` (property test); e2e "lets two tabs of one user work at
  once".
- **Fix.** Ids are assigned in the transaction that queues the mutation; one leading tab talks to
  the server (Web Locks, BroadcastChannel) and reads the queue right before each push.
- **Alternatives.** A client id per tab (a closed tab's queue is stranded); a SharedWorker (missing
  on older Safari and Chrome for Android).
- **Commits.** `f943f8d` (test), `373c2a8`, `298850b` (fix).

### F-30: an interrupted sync loses the user's change

- **What.** The client dropped a mutation as soon as the push said applied, or as soon as any pull
  page's last mutation id covered it, even when the change was on a later page: the edit vanished
  from the screen. It also stored its last mutation id only after a completed pull, so after a
  reload it reused an id the server had already applied, and the new mutation was dropped as a
  duplicate.
- **Why dangerous.** Interrupted syncs are normal here: the user sees the change vanish and may
  enter it twice, or a new change shows as synced although it never applies.
- **Reproduce.** `acknowledgement.spec.ts`, `reload.spec.ts` (sync-core).
- **Fix.** An applied result carries the version of the mutation's change; the client keeps it
  (applied, not resent) until its cursor reaches that version. The pull's last mutation id clears
  mutations with lost answers only on the last page. The state is stored after every push answer.
- **Alternatives.** Only the last page's mutation id (a client under constant writes never shortens
  its queue); returning the server's rows in the push answer (duplicates the pull).
- **Commits.** `ec9fe40`, `479a024` (tests); `9ad66be`, `5a998ac` (fixes).

### F-27: an edit of one field overwrites another client's edit of the other

- **What.** `ticket.update` always wrote title and description with the form's values; of two
  offline edits of different fields the later sync wrote back the other field's old value. Editing
  one field alone was refused or emptied the description.
- **Why dangerous.** A confirmed edit is lost silently everywhere; convergence cannot see it, since
  every replica loses it the same way.
- **Reproduce.** `merge.spec.ts`; simulation property `lost-edit` (`detection.spec.ts` puts the
  starter behaviour back).
- **Fix.** Per-field patches with `base` and `FIELD_CONFLICT` naming both values
  ([3.3.5](#merge-semantics-335)); an edit without `base` (queued by the starter client) still
  applies, last write wins.
- **Alternatives.** Last writer wins per field (same-field edits lost silently); a version per
  ticket (different fields conflict); text merging (out of scope).
- **Commits.** `b9d7f5e` (test), `bcff851` (fix), `ec2ef0a` (simulation property).

### F-01–F-05: five starter tests cannot fail

- **Why dangerous.** The suite reported access, merge and protocol rules as tested while they were
  broken, so a regression stayed green.
- **Reproduce.** `scripts/audit-starter-tests.sh` (results in [Changes to starter
  tests](#changes-to-starter-tests)).

| Id | Starter test | Why it could not fail | Fix (alternative not taken) | Commits |
|---|---|---|---|---|
| F-01 | `pull.spec.ts`, "only returns changes for sites the user can access" | The mocked database returned no rows for any query, so a pull ignoring access passed (it did: F-07) | Replaced by `pull-access.spec.ts` on Postgres (a mock evaluating `WHERE` would test the mock) | `1bac9ad` |
| F-02 | `mutators.spec.ts`, "rejects an invalid status transition" | The assertion was in a `catch` without an assertion count; other rejection tests accepted any code | Every rejection test requires the exact code and unchanged state (`expect.assertions` alone leaves codes unchecked) | `9766718` |
| F-03 | `client.spec.ts`, "numbers local mutations sequentially" | It counted rows and never read an id: it passed with every id 1 | A recording transport checks pushed ids `[1, 2, 3]` (reading the private queue would test internals) | `a96263e` |
| F-04 | `access.spec.ts`, "rejects a mutation on a site the user cannot access" | It varied only the client's `siteId`, so it stayed green under F-08; its fake answered every query alike | The rule is tested on stored rows on Postgres (F-08); `access.spec.ts` tests `accessibleSites` with a fake that fails on unexpected queries | `9edc67e`, `4911186` |
| F-05 | `sync.integration.spec.ts`, "sync protocol (integration)" | It ran `SELECT 1` and was skipped without `DATABASE_URL`, so CI had no integration test | A database-per-file harness, the real app, characterization tests; `REQUIRE_DB=1` in CI | `d9d4b23`, `a9c598a` |

## Changes to starter tests

| Starter test | Change | Reason |
|---|---|---|
| `packages/sync-core/test/mutators.spec.ts` | Rejection tests require the exact code and unchanged state; "creates a ticket" checks one row is written | F-02 |
| `packages/sync-core/test/client.spec.ts` "shows a locally created ticket…" | Checks row content, not only the count | F-03 |
| `packages/sync-core/test/client.spec.ts` "numbers local mutations sequentially" | Checks the ids the client pushes | F-03 |
| `packages/sync-core/test/client.spec.ts` two `it.todo` | Real tests | They never ran, and both behaviours were broken (F-10, F-11) |
| `mutators.spec.ts`, `client.spec.ts` `ticket.create` calls | Pass an `id`; the fake transaction implements `insert` and `now` | Protocol change of F-19 |
| `mutators.spec.ts` "creates a ticket in the open status" | Optional chaining on the created row | `noUncheckedIndexedAccess` |
| `client.spec.ts` `OfflineTransport` | Implements `snapshot` | A `Transport` reads snapshots (F-34) |
| `client.spec.ts` two tests | Clients disposed in `afterEach`; `await client.mutate(...)` | A failing assertion skipped `dispose()` and Jest hung; `mutate` stores before showing (F-10) |
| `client.spec.ts` `makeClient` | Client id `c1` becomes a UUID constant | The server accepts only UUID client ids |
| `apps/server/test/access.spec.ts` | Tests `accessibleSites` for technician and admin with a per-query fake; `authorize` tests removed with `authorize` | F-04, F-08 |
| `apps/server/test/pull.spec.ts` | Replaced by `test/integration/pull-access.spec.ts` | F-01 |
| `apps/server/test/sync.integration.spec.ts` | Replaced by `test/integration/sync.characterization.spec.ts` | F-05 |
| Jest configuration | Server tests resolve workspace packages from source; integration tests are a separate project | Tests could pass against a stale `sync-core` build |

All files, the starter's included, were formatted once by Prettier in commit `88d20f0`, listed in
`.git-blame-ignore-revs`.

Evidence from `scripts/audit-starter-tests.sh`, comparing the starter (`main`) with `476961a` (the
merge that rewrote these tests). For F-01, F-02, F-03 and F-05 a hand-written edit breaks the named
behaviour: the starter test still passes, the replacement fails, and passes on intact code.

| Finding | Sabotage | Starter test, sabotaged | Replacement, sabotaged | Replacement, intact |
|---|---|---|---|---|
| F-01 | pull ignores the site filter | PASS | FAIL | PASS |
| F-02 | invalid status transition allowed | PASS | FAIL | PASS |
| F-03 | all local mutations get id 1 | PASS | FAIL | PASS |
| F-05 | push reports applied mutations as duplicates | PASS | FAIL | PASS |

F-04 needs no sabotage: the starter code already lets a technician change another site's ticket, and
the starter test passes. The two `it.todo` never executed; their replacements assert the behaviour.

## Simulation

Seeded, deterministic simulation of several clients over an unreliable network against the real
server on Postgres, written as fast-check model-based tests. The engine is `packages/sim`; the
server binding, CI corpus and `npm run sim` are in `apps/server/test/simulation`. Why it is built
this way: [decision record](#deterministic-simulation-332).

```mermaid
flowchart LR
  seed[seed] --> gen["fast-check: fc.commands"]
  gen --> open[open: every client syncs]
  open --> faults["fault phase: commands via fc.asyncModelRun"]
  faults --> heal["heal: deliver, answer, advance timers"]
  heal --> check{"properties"}
  check -- violation --> shrink["shrink (seed + path, time limit)"]
  shrink --> report["report: seed, path, replayPath, steps, trace"]
  check -- ok --> next[next run]
```

### What a run does

Fixtures (sites, users, tokens) are derived from positions on an emptied database. **Open:** every
client syncs. **Fault phase:** up to 180 steps:

| Step | What happens |
|---|---|
| `act` | A user creates, edits, changes status, deletes, adds or adjusts a part, moves a ticket, on rows its client shows; text sometimes non-ASCII, at a length limit, or (rejection profiles) invalid |
| `sync` | A client syncs |
| `deliver` / `respond` | The oldest request reaches the network / the oldest answer goes back, each with a fault |
| `redeliver` | A stale copy of an earlier request reaches the server again |
| `tick` | Virtual time advances up to 8 s, firing retries and timeouts |
| `link` | A link goes down, comes back, or starts losing every answer |
| `compact` | The server runs its GC (retention one hour) |
| `away` | A link goes down and two hours pass; after a `compact` the client is reset when it returns |
| `reload` | A device's leading tab is disposed mid-work and a new tab opens on its storage |
| `tab` | A second tab opens, or the leading one closes and the other takes over |
| `poke`, `drop-stream` | The stream delivers a poke, or breaks and is reopened with backoff |
| `revoke`, `grant` | An administrator changes a technician's sites between two requests |

**Faults:** request dropped, duplicated, held and redelivered later, hung (until the client's
timeout), cut mid-body; response dropped, 502 from a "proxy", truncated; link down; one-way
partition; client clock skew up to 90 s. **Heal:** links come back, everything is delivered and
timers advance until nothing is in transit and no queue is pending (400-step budget).

### Properties

| Property | Signature on violation |
|---|---|
| Liveness: every queue drains after healing | `livelock`, `stuck-request`, `rejected-mutation-500` |
| Convergence: every open tab holds exactly the server's live rows of its user's accessible sites (read from `entities` and the run's own access record, never through the server's pull path) | `divergence`, `foreign-site-rows` |
| Access on the wire: every pull and snapshot answer holds and lists only the sites accessible when it was answered | `foreign-site-answer` |
| No lost edits: each ticket field holds the last applied write of that field, derived from the traffic the network carried | `lost-edit` |
| Quantities: each part is its added quantity plus every applied adjustment, once | `wrong-quantity` |
| Rejections reach the user, with the code of the server's first answer | `lost-rejection` |
| No lost mutations: the server's last mutation id equals what the client queued | `lost-mutation` |
| Only rejection codes the profile's actions can cause | `unexpected-rejection` |
| Determinism: a seed run twice gives byte-identical traces (SHA-256), and a replay from seed and path the same trace | run fails |

### Profiles

| Profile | Setup | Actions | Faults |
|---|---|---|---|
| `baseline` | 1 site, 3 technicians, 4 devices, one or two tabs each | create, edit, add part, increase quantity | all but `hang` |
| `rejections` | as `baseline` | all, incl. status races, deletes vs edits, invalid text | all but `hang` |
| `multi-site` | 2 sites; a technician of each, one of both, an admin | as `baseline` | all but `hang` |
| `access` | 3 sites, 5 clients; access revoked and granted | as `baseline` + moves | all but `hang` |
| `full` | as `multi-site`, access revoked and granted | as `rejections` + moves | all |
| `two-instances` | as `full`, requests and GC alternating between two server instances on one database | as `full` | all |

No profile tolerates any signature. Each profile has minimum averages per seed of its run statistics
(every fault kind, timers, resets, reloads, tab changes, contended writes, revocations), checked
over 200 runs in the engine's tests, so a profile cannot quietly stop exercising what it is for.
Lowering a minimum needs a reason here.

### Reproducing a failure

`npm run sim` searches every profile (or `--profile`) for `--runs` scenarios from `--seed`, stops at
the first violation, shrinks it for up to `--shrink-ms` (default 120 s) and prints the seed, path,
shrunk steps, the last trace lines and a ready `Replay` line:

```text
Simulation failed: profile <name>, seed <seed>, path <path> (trace <hash>)
  - <signature> at <client>: missing=… unexpected=… different=…
Replay: npm run sim -- --profile <name> --seed <seed> --path <path> --replay-path '<hint>' --shrink-ms 0 --trace
```

Exit codes: 0 no violation, 1 violations, 2 invalid options, 130 interrupted. It creates and drops a
throw-away database next to `DATABASE_URL`. All options: `npm run sim -- --help`.

### CI corpus and budget

`npm run test:sim` (`corpus.ts`): from seed 1, the first 40 runs of `baseline` and the first 20 of
each other profile except `two-instances` (covered in CI by `two-instances.spec.ts` and the load
smoke profile), the double-run determinism check on the real server, and `detection.spec.ts`.
Budget: 60 s on the CI runner; the step timeout is a safety net only. Changing a seed, a run count
or the budget needs a reason here. The `sim-cli` job checks the command on three operating systems.

The harness is itself tested: against an in-memory reference server with switchable defects (each
must be reported with its signature), per-fault network tests, clock and oracle tests, end-to-end
shrinking, and `detection.spec.ts`, where a mutator id, a wall-clock timestamp (F-19) or the
starter's `ticket.update` (F-27) put back into the real server must fail.

### Results

1000 runs per profile from seed 20261129 (`npm run sim -- --profile <name> --seed 20261129 --runs
1000`, six profiles in parallel, about 10 minutes): no violation.

| Profile | Runs without violations | Revocations / grants / moves per run | Rejections per run | Resets (410) per run | Time per run |
|---|---|---|---|---|---|
| `baseline` | 1000 / 1000 | — | 0.54 | 0.30 | 569 ms |
| `rejections` | 1000 / 1000 | — | 2.50 | 0.29 | 565 ms |
| `multi-site` | 1000 / 1000 | — | 0.41 | 0.30 | 571 ms |
| `access` | 1000 / 1000 | 1.69 / 1.91 / 3.02 | 3.95 | 0.26 | 571 ms |
| `full` | 1000 / 1000 | 0.66 / 0.45 / 0.73 | 3.52 | 0.28 | 548 ms |
| `two-instances` | 1000 / 1000 | 0.66 / 0.45 / 0.73 | 3.52 | 0.28 | 551 ms |

A `full` run averages about 90 fault-phase steps, 5.7 dropped requests, 1.3 duplicates, 0.4 hung
requests, 2.4 dropped answers, 1.6 links down, 0.7 reloads, 1.5 compactions and 0.3 resets.

**Seeds that found defects of the starter code** (searches of 1000 runs per profile; paths verified
on the parent of each fix with `npm run sim -- --profile <name> --seed <seed> --path <path>
--shrink-ms 0 --trace`):

| Defect | Signature | Seed | Runs that showed it | Verified paths | Fix |
|---|---|---|---|---|---|
| F-23 | `rejected-mutation-500` | 1 | `rejections` 703, `full` 644 | 0 | `0abb406` |
| F-07 | `foreign-site-rows` | 20261126 | `multi-site` 877, `full` 777 | 0, 1, 2 | `fa7ffb0` |
| Starter client without a request timeout | `stuck-request` | 20261126 | `full` 415 | 1 | `c1605bb` |

### Limitations

- Requests reach the server one at a time, so transaction races (categories 1 and 2) are tested
  concurrently on Postgres instead (`commit-order.spec.ts`, `duplicates.spec.ts`,
  `client-ids.spec.ts`, `lock-order.spec.ts`).
- The stream is simulated; the SSE endpoint is tested over HTTP, across instances, in e2e and under
  load.
- Storage is `MemoryStorage`; IndexedDB is tested on fake-indexeddb and in Chromium.
- Traces are compared within one environment; another fast-check version may generate other
  scenarios from a seed, so the corpus and paths hold for the locked version.

## Load test

```bash
npm run load                         # full: 250 clients, 120 s (the numbers below)
npm run load -- --profile smoke      # 200 clients, 20 s, as CI runs it
npm run load -- --help
```

**Method.** The command builds the server, creates and migrates a database of its own and starts
**two server processes** on it. It seeds 10 sites and one technician per five clients and drives
**real `SyncClient`s** over HTTP and SSE on worker threads. Each client acts after an exponential
pause (mean 3 s): creates, edits, changes status, adds and adjusts parts, moves and deletes tickets,
so rejections come from real races. Half of the clients write through the instance holding their
stream, half through the other, so pokes cross instances. Failures on a schedule fixed by the seed:
about 10 % of clients offline at any time for 1–10 s; at 40 % of the run the database terminates
both instances' listening sessions; at 60 % instance b is killed with SIGKILL mid-push and restarted
after 2 s. Two probe readers check SSE delivery in both directions between instances. Then actions
stop, clients come back, and the run checks **convergence** with the simulation's oracle; it fails
on divergence or any 5xx outside the kill window. Delivery is measured end to end, from the writer's
`mutate` to another client holding the change; *steady* counts deliveries with writer and reader
online throughout.

**Results** (seed 20261130, three runs; Apple M1, 8 cores, 16 GB; Node 24.21, Postgres 16.16 in
Docker, everything on one machine):

| What | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| Clients, users, sites, instances | 250, 50, 10, 2 | same | same |
| Mutations queued (about 120 s) | 9709 (81/s) | 9776 (81/s) | 9759 (81/s) |
| Server outcomes: applied, rejected, copies | 9607, 101, 41 | 9688, 87, 17 | 9690, 70, 19 |
| Rejections by code: `NOT_FOUND`, `NEGATIVE_QUANTITY`, `STATUS_CONFLICT` | 60, 34, 7 | 45, 32, 10 | 36, 24, 10 |
| Delivery to another client, steady: p50, p95, p99 | 284, 1382, 3251 ms | 202, 822, 3064 ms | 212, 932, 3301 ms |
| Delivery, all (offline readers included): p50, p95, p99 | 357, 6089, 10677 ms | 239, 5734, 10434 ms | 255, 5897, 10638 ms |
| Server: commit to poke, p50, p95, p99 | 172, 437, 490 ms | 162, 399, 480 ms | 163, 409, 482 ms |
| Change log at the end | 9900 entries, 4.4 MiB | 9987, 4.4 MiB | 10001, 4.5 MiB |
| Full reloads (snapshots) | 253 | 252 | 252 |
| Failures injected: offline periods, listen sessions killed, instances killed | 544, 2, 1 | 546, 2, 1 | 546, 2, 1 |
| Errors outside the kill window | none | none | none |
| Convergence after actions stopped | 2.4 s | 2.6 s | 2.6 s |
| Busiest client thread: busy, event-loop delay p99 | 26 %, 13 ms | 24 %, 12 ms | 25 %, 12 ms |

Full reloads are the clients' first snapshots (a run is shorter than the retention; resets are
covered by the simulation); a client that lost the first answer and asked again counts twice. The
client threads were mostly idle, so the latency is the system's: two servers, Postgres in Docker and
the clients sharing eight cores. Latency is reported, not asserted: a threshold here would judge the
machine as much as the system.

## Indexes

Each index was chosen with `EXPLAIN (ANALYZE, BUFFERS)` before and after, after `ANALYZE`, on a
database of a million log entries over 100 sites, 300 000 entities (10 % deleted) and 500 000
mutation results (local Postgres 16). `indexes.spec.ts` checks in CI, on 200 000 log entries after
`ANALYZE`, that the queries of pull, snapshot, access checks (user sites, token) and the expiry of
mutation results use their index and scan neither the log nor the entities sequentially; the plans
of the GC batch queries were checked by hand on the large database. The indexes added by migrations
are built and dropped `CONCURRENTLY`, outside a transaction.

| Query | Without the index | With it | Index |
|---|---|---|---|
| Pull of a site without recent changes (`version > $1 AND version <= $2 AND site_id = ANY($3) ORDER BY version LIMIT 501`), from 0 / mid-log | parallel seq scan, 35 / 21 ms | 0.05 / 0.008 ms | `change_log_site_version_idx (site_id, version)` |
| Pull of busy sites (1 / 10 sites) | — | 9.5 / 0.7 ms, primary key (its order is the page's) | `change_log_pkey` |
| Snapshot page in a site of 100 000 rows (`NOT deleted AND site_id = ANY(…) AND (site_id, entity, id) > (…) ORDER BY … LIMIT 501`) | 19 ms, 50 101 rows read and sorted | 2.6 ms, 501 rows | `entities_snapshot_idx (site_id, entity, id) WHERE NOT deleted` |
| Results of the applied mutations of a GC batch | 25 ms (seq scan) | 2 ms | `mutation_results_applied_version_idx (version) WHERE status = 'applied'` |
| Next GC batch (`version > floor ORDER BY version LIMIT 5000`) | — | 7 ms | `change_log_pkey` |
| Expiring results without a version, 5000 at a time | 9.1 / 16.7 ms; 16.5 ms per run when nothing is left | 1.6 / 1.4 ms; 0.4 / 0.02 ms | `mutation_results_expiring_idx (created_at) WHERE version IS NULL AND (status = 'applied' OR message IS NOT NULL)` |
| Sites of a user | — | 0.08 ms | `user_sites_pkey` |
| User of a token | — | index on 10 000 users (seq scan on 300 is cheaper) | `users_token_hash_key` |

A mutation that needs a ticket's parts loads and locks them through the partial expression index
`entities_part_ticket_idx`. The site index costs one entry per change: the push benchmark gave
607–638 mutations/s with and without it, within the noise. Not added: `user_sites (site_id)` and
`clients (user_id)` (no query reads by them) and a covering index for pull (it would copy the log's
`data`). `change_log_created_idx` was dropped: the GC removes by version, and every write paid for
it.

## Observability

### Logs

One JSON record per line on stdout (pino through `nestjs-pino`) at `LOG_LEVEL` and above. Every
request record carries its `requestId` (returned in `X-Request-Id`, always the server's own); the
request's end is logged with path, status, duration, `userId` and `clientId` (`warn` for 4xx,
`error` for 5xx; `/health` probes and CORS preflights are not logged). The request logger runs before
the body parser, so a body that is too large or not JSON is logged too. Every record written while a
mutation is handled, the database layer's included, carries `clientId`, `mutationId` and `mutation`
(an `AsyncLocalStorage` context); a rejection is logged as `mutation.rejected` with its code. Records
have a fixed `msg` and an `event` name (`client.refused`, `stream.token_invalid`, `db.query_failed`,
`listen.lost`, `gc.collected`, …) with facts as fields.

No secret reaches the log: serializers keep an allow-list of request and error fields (no query
string, no query parameters, no driver `detail`), and `redact` removes known secret paths.
`secrets-in-logs.spec.ts` drives every path that logs about a request and finds no form of any token
(as sent, or its hash in hex, base64 or as a Buffer).

### Metrics

`GET /metrics` (Prometheus text format, `prom-client`) on its own port (`METRICS_PORT`, loopback by
default), never on the API's. Labels come from fixed sets only, never a user, client or site id
(`metrics.spec.ts` adds users and sites and finds no new series).

| Metric | Type | What |
|---|---|---|
| `fieldsync_change_delivery_seconds` | histogram | Task 3.3.8: write to delivery to another client (a client's own changes excluded) |
| `fieldsync_poke_delay_seconds` | histogram | From a change being announced to its poke being written to a stream |
| `fieldsync_mutations_rejected_total{code}` | counter | Task 3.3.8: rejections by code, each code exported from 0 |
| `fieldsync_streams_open` | gauge | Task 3.3.8: open streams of the instance |
| `fieldsync_change_log_entries` | gauge | Task 3.3.8: log size, `head − floor` |
| `fieldsync_resets_total{route,reason}` | counter | Task 3.3.8: full reloads asked for (410) |
| `fieldsync_snapshots_started_total` | counter | Snapshots started |
| `fieldsync_mutations_total{outcome}` | counter | Mutations applied, rejected, duplicate |
| `fieldsync_change_log_head_version`, `…_floor_version`, `fieldsync_change_log_bytes` | gauge | The log's range and size |
| `fieldsync_http_request_duration_seconds{route,method,status_class}` | histogram | Request durations, streams excluded |
| `fieldsync_db_pool_connections{state}` | gauge | Pool: total, idle, waiting |
| `fieldsync_table_dead_tuples{table}`, `fieldsync_db_oldest_xmin_age_seconds` | gauge | Vacuum health of the hot tables |
| `fieldsync_notification_queue_usage_ratio` | gauge | `pg_notification_queue_usage()`; NOTIFY fails when full |
| `fieldsync_listen_connected`, `…_reconnects_total`, `fieldsync_notifications_received_total` | gauge, counters | The change listener |
| `fieldsync_metrics_collect_errors_total{source}` | counter | Scrapes that could not read the database |

Database figures come from one read-only query per scrape with a 2-second timeout; if the database
does not answer, the scrape still succeeds. They are the same on every instance (aggregate with
`max`, counters with `sum`). The delays compare clocks of two instances, so hosts need NTP.

### Health

`GET /health/live` checks only the process. `GET /health/ready` (`@nestjs/terminus`) is up when the
database answers within a second, no migration is pending, the change listener is connected and the
server is not shutting down (it turns down at the first shutdown hook). `GET /health` keeps its
starter answer. The Docker healthcheck asks `/health/ready`.

### Alerts

`ops/prometheus/alerts.yml`, checked and unit-tested with `promtool` in CI (`alerts.test.yml`). The
objective: 95 % of pokes within 1 s of commit. Runbook:

| Alert | Meaning | First steps |
|---|---|---|
| `FieldSyncNotListening` (critical) | An instance has not listened for 2 min; its streams get no pokes | Its log (`listen.lost`); database reachability; `pg_stat_activity` for `fieldsync-server-listen` |
| `FieldSyncNotificationQueueFilling` (critical) | Notification queue over half full; when full every write fails | A listener that does not read (blocked event loop); Postgres logs name the session |
| `FieldSyncServerErrors` (critical) | Over 1 % of requests 5xx for 10 min | Records at `error`; `fieldsync_db_pool_connections`; database health |
| `FieldSyncPokesSlow` | Poke p95 over 1 s for 10 min | Push duration, lock waits on `log_head`, instance CPU |
| `FieldSyncInternalRejections` | A mutation rejected as `INTERNAL`: a defect | The `mutation.failed` record with `clientId`, `mutationId`, stack |
| `FieldSyncLongTransaction` | A transaction holds back vacuum over 10 min | `pg_stat_activity` by `xact_start` |
| `FieldSyncDatabasePoolWaiting` | Requests wait for a connection for 5 min | `DB_POOL_MAX` vs load; `db.query_slow` records |

Tracing is not used: one service and one database, and a request is followed through `requestId`,
`clientId` and `mutationId` in the log; OpenTelemetry pays off once requests cross services.

## Limitations & what we'd do differently

The limits of each decision are in its record above. What we would do next or differently: upgrade
NestJS and Next.js, partition the change log once it outgrows the server's memory
([3.3.6](#change-log-lifecycle-336)), and keep request limits in a shared store if one is available
([Rate limiting](#rate-limiting)). Limits of the project as a whole:

- **NestJS 10 and Next.js 14 are kept as in the starter**; Node runs the 24 LTS line (the starter
  had Node 20, which left long-term support in April 2026). `npm audit` reports 18 known
  vulnerabilities (critical in `next` and `cross-spawn`; high in `multer`, `lodash`, `js-yaml`,
  `postcss`, `eslint-config-next`). None is reachable at run time: `body-parser` is raised to 1.20.9
  with an npm `overrides` entry (before, one compressed request with trailing bytes crashed the
  process, GHSA-27r3-jxmh-p828); the API has no multipart endpoints (`multer`); Swagger feeds no
  input to `lodash`/`js-yaml`; `postcss` and `eslint-config-next` run only in development;
  `cross-spawn` is installed with TypeORM, but only the command line of its `glob` package uses it,
  and the vulnerability concerns Windows; no Next.js server runs. The upgrade path is NestJS 11 or
  later and a current Next.js, each as its own change with the full suite as the safety net.
- Docker base images are pinned by tag, not by digest: Node to an exact release
  (`node:24.23.0-alpine`), nginx to its stable branch (`nginxinc/nginx-unprivileged:1.30-alpine`),
  which its maintainers rebuild with Alpine's fixes. CI reports the images' known vulnerabilities
  (Trivy) without failing.
- The web app needs a secure context (HTTPS or `localhost`): `crypto.randomUUID` and Web Locks are
  exposed only there.
- The web app has no buttons to move or delete a ticket. `ticket.move` and `ticket.delete` are part of
  the protocol, and server tests and the simulation cover what they do to every client.
- Tokens never expire and there is no endpoint to manage users, sites or access (task, section 9):
  an administrator changes them in the database. Demo tokens are short and public (`SEED_DEMO`,
  development only).
- The listening connection needs a session of its own, so it cannot go through a transaction-mode
  pooler; a full Postgres notification queue would stop writes (alerted at half).
- Observability stops at stdout and `/metrics`: shipping, storage and a Prometheus are the
  platform's.
- The load test runs everything on one machine: its numbers show behaviour under failures and the
  shape of latency, not production capacity.
- Signing out with unsynced changes discards them after a confirmation; signing in again with a new
  token reopens the database and loses what was typed into an open form and not yet saved.
- The OpenAPI document is 3.0 (`@nestjs/swagger` 8, the last version for NestJS 10).
