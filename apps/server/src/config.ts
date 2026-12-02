import { MAX_PUSH_BODY_BYTES } from '@fieldsync/sync-core';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { Expose, plainToInstance, Transform, type TransformFnParams } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsBoolean,
  IsDefined,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  ValidateBy,
  validateSync,
  type ValidationArguments,
} from 'class-validator';
import { IntegerIn as IntegerBetween, trimmed } from './validation';

/** Largest delay setInterval accepts; larger values silently become 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;

/** Shortest retention of the change log and of mutation results, in seconds (see CHANGELOG_RETENTION_SECONDS). */
export const MIN_RETENTION_SECONDS = 3_600;

/** The default retention of mutation results is twice the log's, and never less than this (14 days). */
const DEFAULT_MIN_RESULT_RETENTION_SECONDS = 1_209_600;

/** A blank value counts as unset, so the setting gets its default. */
function isBlank(value: unknown): boolean {
  return typeof value === 'string' && value.trim() === '';
}

/** The message of a failed check, with the offending value (never used for secrets). */
function withValue(text: string): (args: ValidationArguments) => string {
  return (args) => `${args.property} ${text} (got "${String(args.value)}")`;
}

/** Accepts exactly "true" or "false". */
const ToBoolean = () =>
  Transform(({ value }: TransformFnParams) => {
    const v = trimmed(value);
    return v === 'true' ? true : v === 'false' ? false : v;
  });

/**
 * A comma-separated list of browser origins (`scheme://host[:port]`, no path), each kept in the form
 * browsers send in the `Origin` header: lower case, without a trailing slash.
 */
const ToOriginList = () =>
  Transform(({ value }: TransformFnParams) => {
    const v = trimmed(value);
    if (Array.isArray(v)) return v as unknown[];
    return typeof v === 'string'
      ? v
          .split(',')
          .map((o) => o.trim().toLowerCase())
          .filter((o) => o !== '')
      : v;
  });
const ORIGIN = /^https?:\/\/[a-z0-9.-]+(?::\d{1,5})?$|^https?:\/\/\[[0-9a-f:.]+\](?::\d{1,5})?$/;

/**
 * Express's `trust proxy` setting (which proxies in front of the server may set X-Forwarded-For, so
 * that the client's address is known): "false", a number of hops, or a comma-separated list of
 * addresses, subnets and the names loopback, linklocal, uniquelocal (Express "Behind proxies").
 */
const ToTrustProxy = () =>
  Transform(({ value }: TransformFnParams) => {
    const v = trimmed(value);
    if (v === 'false' || v === false) return false;
    return typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  });
const PROXY_ENTRY = /^(?:loopback|linklocal|uniquelocal|[0-9a-f.:]+(?:\/\d{1,3})?)$/i;
function isTrustProxy(value: unknown): boolean {
  if (value === false) return true;
  if (typeof value === 'number') return Number.isInteger(value) && value >= 1 && value <= 10;
  return typeof value === 'string' && value.split(',').every((entry) => PROXY_ENTRY.test(entry.trim()));
}

/** pino's log levels, plus `silent`. */
export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** A host to listen on: an IPv4 or IPv6 address, or a host name. */
const LISTEN_HOST = /^(?:[0-9a-z.-]+|[0-9a-f:.]+)$/i;

/** An integer setting; the message names the variable and its value (settings are never secrets here). */
function IntegerIn(min: number, max: number): PropertyDecorator {
  return IntegerBetween(min, max, { message: withValue(`must be an integer from ${min} to ${max}`) });
}

/**
 * The server's settings, read once at startup and validated as a whole (see {@link loadConfig}), so
 * a bad value stops the process with one report instead of misbehaving later. Property names are
 * the variable names. The class is also the Nest injection token of the validated instance.
 */
export class AppConfig {
  /** HTTP port of the API. */
  @Expose()
  @IntegerIn(1, 65_535)
  PORT = 3001;

  /**
   * Postgres connection string. Secret: never logged or echoed in errors. Only the scheme is
   * checked: the rest follows libpq rules that pg implements (Unix sockets as `?host=/dir`,
   * defaults from PG* variables of the real environment; `.env` supplies only the settings declared
   * here), and an unreachable database is reported when the server connects.
   */
  @Expose()
  @Transform(({ value }: TransformFnParams) => trimmed(value))
  @IsDefined({ message: '$property is required (a postgres:// connection string)' })
  @IsString({ message: '$property must be a postgres:// or postgresql:// connection string (value not shown)' })
  @Matches(/^postgres(?:ql)?:\/\//i, {
    message: '$property must be a postgres:// or postgresql:// connection string (value not shown)',
  })
  DATABASE_URL!: string;

  /** Maximum connections in the server's database pool. */
  @Expose()
  @IntegerIn(1, 1_000)
  DB_POOL_MAX = 20;

  /** Insert the demo sites, users and well-known tokens on startup. Development only. */
  @Expose()
  @ToBoolean()
  @IsBoolean({ message: withValue('must be "true" or "false"') })
  SEED_DEMO = false;

  /**
   * Longest wait for a row lock, per lock (PostgreSQL lock_timeout), on the server's connections. A
   * transaction that hangs while holding the change log's head must not stop every writer: they get
   * a 503 and retry instead of waiting. The migration command waits for its locks this long too.
   */
  @Expose()
  @IntegerIn(1, 600_000)
  DB_LOCK_TIMEOUT_MS = 2_000;

  /** Longest run of one statement on the server's connections (PostgreSQL statement_timeout). */
  @Expose()
  @IntegerIn(1, 3_600_000)
  DB_STATEMENT_TIMEOUT_MS = 15_000;

  /**
   * A session of the server that idles inside a transaction this long is ended by Postgres, which
   * rolls the transaction back and frees its locks (idle_in_transaction_session_timeout).
   */
  @Expose()
  @IntegerIn(1, 3_600_000)
  DB_IDLE_IN_TRANSACTION_TIMEOUT_MS = 10_000;

  /**
   * Change-log entries older than this are removed by the GC; a client whose cursor falls behind
   * them is reset (410 RESET_REQUIRED) and reloads its state from a snapshot. At least an hour: a
   * snapshot started at the head of the log stays valid until the changes after it are this old, so
   * a snapshot (with the tail of the log after it) must finish within the retention.
   */
  @Expose()
  @IntegerIn(MIN_RETENTION_SECONDS, 2_147_483_647)
  CHANGELOG_RETENTION_SECONDS = 604_800;

  /**
   * Results of rejected mutations, and of applied ones that changed nothing, are kept this long to
   * answer retried copies of them; results of applied mutations go with the log entries of their
   * changes. After it a rejection keeps only its code. Never shorter than the change-log retention, so
   * a client that is reset still learns why its mutations were rejected. Unset, it is twice the
   * change-log retention, at least 14 days.
   */
  @Expose()
  @IsOptional()
  @IntegerIn(MIN_RETENTION_SECONDS, 2_147_483_647)
  MUTATION_RESULT_RETENTION_SECONDS!: number;

  /** Most change-log entries one GC transaction removes, so that no transaction holds locks for long. */
  @Expose()
  @IntegerIn(100, 100_000)
  GC_BATCH_SIZE = 5_000;

  /** How often the change-log GC runs. At least a second: a GC that runs more often only loads the database. */
  @Expose()
  @IntegerIn(1_000, MAX_TIMER_MS)
  GC_INTERVAL_MS = 3_600_000;

  /**
   * Largest JSON request body, in bytes. At least what the client puts in one push, so a batch the
   * client sends is never refused for its size; at most 64 MiB.
   */
  @Expose()
  @IntegerIn(MAX_PUSH_BODY_BYTES, 67_108_864)
  JSON_BODY_LIMIT_BYTES = 2_097_152;

  /**
   * Interval of the heartbeat event on an idle notification stream. Clients treat a stream that
   * stays silent for three intervals as dead and reconnect; a proxy that drops idle connections sees
   * traffic (the HTML standard suggests a keep-alive "every 15 seconds or so"). At most a minute.
   */
  @Expose()
  @IntegerIn(1_000, 60_000)
  STREAM_HEARTBEAT_MS = 15_000;

  /**
   * Most notification streams one user may have open at once on one server instance. A browser
   * keeps one for all its tabs (the leading tab's), so this is about devices; a further stream is
   * refused with 429 instead of holding a connection and a timer each.
   */
  @Expose()
  @IntegerIn(1, 100)
  STREAMS_PER_USER = 5;

  /**
   * Request limits (see README, Configuration): per client address for every request before its
   * token is checked, and per user for writes (push, retire), reads (pull, snapshot, /me) and stream
   * connections. A request over a limit is answered 429 with Retry-After.
   */
  @Expose()
  @IntegerIn(1, 1_000_000)
  THROTTLE_IP_PER_MINUTE = 1_200;

  @Expose()
  @IntegerIn(1, 100_000)
  THROTTLE_WRITE_PER_SECOND = 20;

  @Expose()
  @IntegerIn(1, 1_000_000)
  THROTTLE_WRITE_PER_MINUTE = 600;

  @Expose()
  @IntegerIn(1, 100_000)
  THROTTLE_READ_PER_SECOND = 50;

  @Expose()
  @IntegerIn(1, 1_000_000)
  THROTTLE_READ_PER_MINUTE = 3_000;

  @Expose()
  @IntegerIn(1, 100_000)
  THROTTLE_STREAM_PER_MINUTE = 10;

  /**
   * Which proxies in front of the server are trusted to name the client's address (X-Forwarded-For),
   * as Express's `trust proxy`: "false" (none, the default), a number of hops, or a comma-separated
   * list of addresses, subnets and loopback/linklocal/uniquelocal. Only the per-address limit uses it.
   */
  @Expose()
  @ToTrustProxy()
  @ValidateBy(
    { name: 'isTrustProxy', validator: { validate: isTrustProxy } },
    { message: withValue('must be "false", a number of hops from 1 to 10, or a list of addresses and subnets') },
  )
  TRUST_PROXY: false | number | string = false;

  /**
   * Browser origins allowed to call the API (CORS), comma-separated, for example the web app's
   * `https://fieldsync.example.com`. Requests from other origins get no CORS headers, so browsers do
   * not let pages there read the answers. Clients outside a browser send no Origin and are not affected.
   */
  @Expose()
  @ToOriginList()
  @ArrayNotEmpty({ message: '$property must name at least one origin' })
  @Matches(ORIGIN, {
    each: true,
    message: withValue('must be a comma-separated list of origins such as https://app.example.com (no path)'),
  })
  CORS_ORIGINS: string[] = ['http://localhost:3000'];

  /** Serve the OpenAPI description and Swagger UI at /docs. */
  @Expose()
  @ToBoolean()
  @IsBoolean({ message: withValue('must be "true" or "false"') })
  API_DOCS_ENABLED = false;

  /** Lowest level written to the log (pino levels); `silent` writes nothing. */
  @Expose()
  @Transform(({ value }: TransformFnParams) => {
    const v = trimmed(value);
    return typeof v === 'string' ? v.toLowerCase() : v;
  })
  @IsIn(LOG_LEVELS, { message: withValue(`must be one of ${LOG_LEVELS.join(', ')}`) })
  LOG_LEVEL: LogLevel = 'info';

  /**
   * Port of the Prometheus endpoint (`GET /metrics`), served apart from the API so that the API's
   * port never exposes it. 0 takes a free port (tests).
   */
  @Expose()
  @IntegerIn(0, 65_535)
  METRICS_PORT = 9464;

  /**
   * Address the metrics endpoint listens on: the loopback interface unless set, so it is reachable
   * from the network only when asked for (a container sets 0.0.0.0 for a scraper in its network).
   */
  @Expose()
  @Transform(({ value }: TransformFnParams) => trimmed(value))
  @Matches(LISTEN_HOST, { message: withValue('must be an IPv4 or IPv6 address or a host name') })
  METRICS_HOST = '127.0.0.1';

  /**
   * How often the connection that listens for change notifications is checked with a query. A
   * connection that a network device dropped silently reports no error; the check finds it, and the
   * server reconnects (and pokes every stream, since notifications may have been missed).
   */
  @Expose()
  @IntegerIn(1_000, 60_000)
  LISTEN_HEALTHCHECK_MS = 10_000;
}

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/**
 * Converts and checks every setting and throws {@link ConfigError} listing all problems at once.
 * Variables that are not settings are dropped. Problems name the variable and never contain the
 * database URL; the validation errors themselves, which carry the values, are not kept.
 */
export function validate(env: Record<string, unknown>): AppConfig {
  const set = Object.fromEntries(Object.entries(env).filter(([, value]) => !isBlank(value)));
  const config = plainToInstance(AppConfig, set, {
    excludeExtraneousValues: true,
    exposeDefaultValues: true,
  });
  const errors = validateSync(config, {
    stopAtFirstError: true,
    validationError: { target: false, value: false },
  });
  const problems = errors.flatMap((e) => Object.values(e.constraints ?? {}));
  if (problems.length === 0 && (config.MUTATION_RESULT_RETENTION_SECONDS as number | undefined) === undefined) {
    config.MUTATION_RESULT_RETENTION_SECONDS = Math.max(
      DEFAULT_MIN_RESULT_RETENTION_SECONDS,
      Math.min(2 * config.CHANGELOG_RETENTION_SECONDS, 2_147_483_647),
    );
  }
  if (problems.length === 0 && config.MUTATION_RESULT_RETENTION_SECONDS < config.CHANGELOG_RETENTION_SECONDS) {
    problems.push(
      `MUTATION_RESULT_RETENTION_SECONDS must not be shorter than CHANGELOG_RETENTION_SECONDS ` +
        `(got ${config.MUTATION_RESULT_RETENTION_SECONDS} and ${config.CHANGELOG_RETENTION_SECONDS})`,
    );
  }
  if (problems.length === 0 && config.METRICS_PORT !== 0 && config.METRICS_PORT === config.PORT) {
    problems.push(
      `METRICS_PORT must differ from PORT, so the API's port never serves the metrics (got ${config.PORT})`,
    );
  }
  if (problems.length > 0) throw new ConfigError(problems);
  return Object.freeze(config);
}

/** Settings for an application built in-process (tests), instead of process.env and `.env`. */
export type EnvOverride = Record<string, string | undefined>;

/**
 * The validated settings (see {@link validate}). Without `env` they come from the process
 * environment and from `.env` in `cwd`, where a variable of the process environment wins over the
 * file. With `env` only that object is read, so tests can build several applications with
 * different settings in one process. Neither changes the process environment.
 */
export function loadConfig(env?: EnvOverride, cwd: string = process.cwd()): AppConfig {
  return validate(env ?? { ...readDotEnv(cwd), ...process.env });
}

/**
 * The entries of `.env` in `cwd`, or none when there is no such file (Node.js `util.parseEnv`).
 * Entries that are not settings, PG* included, are dropped by {@link validate}: none of them reaches
 * the process environment, where the database driver would read it.
 *
 * Trailing spaces and tabs are cut first: `parseEnv` reads on past a value of nothing else, so
 * `PORT= ` would take the next line as its value.
 */
function readDotEnv(cwd: string): Record<string, string | undefined> {
  const file = resolve(cwd, '.env');
  return existsSync(file) ? parseEnv(readFileSync(file, 'utf8').replace(/[ \t]+$/gm, '')) : {};
}
