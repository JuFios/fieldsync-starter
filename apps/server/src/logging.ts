import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Params } from 'nestjs-pino';
import { stdTimeFunctions, type DestinationStream, type LevelWithSilent } from 'pino';
import { pinoHttp, type HttpLogger, type Options } from 'pino-http';
import { isLowerCaseUuid } from '@fieldsync/sync-core';
import type { AppConfig } from './config';

/**
 * The response header that names the request's id, which every record about the request carries.
 * The id is always the server's own: one a caller chose could be anything it holds, its token
 * included, and would then be written to the log and echoed back.
 */
export const REQUEST_ID_HEADER = 'X-Request-Id';

/**
 * Fields every log record written inside a unit of work carries, whatever logged it: the client and
 * mutation a push applies, or the background task (GC, change listener) that runs. Kept in an
 * AsyncLocalStorage (Node.js "Asynchronous context tracking"), so code that logs needs no parameter
 * for them; pino adds them to each record through its `mixin` option.
 */
export interface LogContext {
  clientId?: string;
  mutationId?: number;
  mutation?: string;
  task?: string;
}

const logContext = new AsyncLocalStorage<LogContext>();

/** Runs `fn` with these fields added to every log record written inside it, in any async step. */
export function withLogContext<T>(fields: LogContext, fn: () => T): T {
  return logContext.run({ ...logContext.getStore(), ...fields }, fn);
}

/** The fields of the current unit of work, as a new object (pino mutates what `mixin` returns). */
export function currentLogContext(): LogContext {
  return { ...logContext.getStore() };
}

/** Express adds these to Node's request; the authentication guard adds `user`. */
type LoggedRequest = IncomingMessage & {
  id?: unknown;
  originalUrl?: string;
  user?: { id?: unknown };
  query?: Record<string, unknown>;
  body?: unknown;
};

/** The path of a request without its query string, which may carry a secret (a token in the URL). */
function pathOf(req: LoggedRequest): string | undefined {
  const url = req.originalUrl ?? req.url;
  return typeof url === 'string' ? url.split('?')[0] : undefined;
}

/**
 * What the log keeps of a request: an allow-list. pino's standard serializer writes every header
 * (`authorization` holds the token) and the URL with its query string; neither is kept.
 */
export function serializeRequest(req: LoggedRequest): Record<string, unknown> {
  return { id: req.id, method: req.method, path: pathOf(req) };
}

export function serializeResponse(res: ServerResponse): Record<string, unknown> {
  return { statusCode: res.statusCode };
}

/**
 * What the log keeps of an error: an allow-list. pino's standard serializer copies every enumerable
 * property, and a failed query's error (TypeORM QueryFailedError) carries the query's `parameters`
 * (a token's hash on the authentication path) and the driver's `detail`, which names key values.
 */
export function serializeError(err: unknown, depth = 0): Record<string, unknown> {
  if (!(err instanceof Error)) return { message: String(err) };
  const code = (err as { code?: unknown }).code;
  const cause = depth < 3 && err.cause !== undefined ? { cause: serializeError(err.cause, depth + 1) } : {};
  return {
    type: err.constructor.name,
    message: err.message,
    stack: err.stack,
    ...(typeof code === 'string' ? { code } : {}),
    ...cause,
  };
}

/** The client id of a sync request, when it names one that is a well-formed id. */
function clientIdOf(req: LoggedRequest): string | undefined {
  const fromQuery = req.query?.clientId;
  const fromBody =
    typeof req.body === 'object' && req.body !== null ? (req.body as { clientId?: unknown }).clientId : undefined;
  const id = typeof fromQuery === 'string' ? fromQuery : fromBody;
  return typeof id === 'string' && isLowerCaseUuid(id.toLowerCase()) ? id : undefined;
}

/** The level of the record written when a request ends. */
export function requestLogLevel(_req: IncomingMessage, res: ServerResponse, err?: Error): LevelWithSilent {
  if (err !== undefined || res.statusCode >= 500) return 'error';
  // Refusals are security events (OWASP A09): a bad or missing token, another user's client id, too
  // many requests. Other client errors are warnings as well, so they stand out from normal traffic.
  if (res.statusCode >= 400) return 'warn';
  return 'info';
}

/**
 * The paths whose requests end without a record: health probes, which an orchestrator sends every
 * few seconds. Their failures show in the readiness answer and the metrics.
 */
function isProbe(req: IncomingMessage): boolean {
  return (req.url ?? '').startsWith('/health');
}

/**
 * `nestjs-pino` settings: one JSON record per line on stdout (or on `destination`), with the request
 * id on every record written while a request is handled, the user and client of the request on its
 * final record, and the unit of work's fields (see {@link LogContext}) on every record. Serializers
 * are allow-lists, and `redact` removes the known secret paths again in case a record carries a raw
 * request or error anyway (OWASP Logging Cheat Sheet: never log session ids or access tokens).
 */
export function loggerParams(config: AppConfig, destination?: DestinationStream): Params {
  const options = {
    level: config.LOG_LEVEL,
    timestamp: stdTimeFunctions.isoTime,
    formatters: { level: (label: string) => ({ level: label }) },
    mixin: currentLogContext,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.query.token',
        'err.parameters',
        'err.driverError',
        'err.detail',
        '*.token',
        '*.tokenHash',
      ],
      censor: '[Redacted]',
    },
    // The serializers get the raw objects, so nothing reaches the record but what they return.
    wrapSerializers: false,
    serializers: { req: serializeRequest, res: serializeResponse, err: serializeError },
    genReqId: (_req: IncomingMessage, res: ServerResponse) => {
      const id = randomUUID();
      res.setHeader(REQUEST_ID_HEADER, id);
      return id;
    },
    // Records written while a request is handled carry its id alone; its final record has the rest.
    quietReqLogger: true,
    customAttributeKeys: { reqId: 'requestId' },
    // pino-http asks when the request starts and again when it ends, and writes both answers: a client
    // id known at the start would be in the record twice. Until the first answer `res.log` is not set.
    customProps: (req: LoggedRequest, res: { log?: unknown }) => {
      if (res.log === undefined) return {};
      const userId = req.user?.id;
      const clientId = clientIdOf(req);
      return {
        ...(typeof userId === 'string' ? { userId } : {}),
        ...(clientId === undefined ? {} : { clientId }),
      };
    },
    customLogLevel: requestLogLevel,
    autoLogging: { ignore: isProbe },
  };
  return {
    pinoHttp: destination === undefined ? options : [options, destination],
    // The application registers the request logger itself, ahead of the body parser (see
    // requestLogger); nestjs-pino then takes the request's logger from it instead of adding its own.
    useExisting: true,
  };
}

/**
 * The middleware that names a request and writes its final record, with the settings the
 * application's logger has. nestjs-pino would register it as a module middleware, which Nest runs
 * after every `app.use`, the body parser included.
 */
export function requestLogger({ pinoHttp: settings }: Params): HttpLogger {
  return Array.isArray(settings) ? pinoHttp(...settings) : pinoHttp(settings as Options);
}
