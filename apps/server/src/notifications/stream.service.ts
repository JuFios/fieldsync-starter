import { HttpStatus, Injectable, Logger, type MessageEvent, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  asyncScheduler,
  catchError,
  defer,
  EMPTY,
  finalize,
  from,
  interval,
  Observable,
  Subject,
  switchMap,
  takeUntil,
  throttleTime,
} from 'rxjs';
import type { EnvironmentVariables } from '../config/config';
import { Metrics } from '../observability/metrics';
import { ProblemException } from '../common/problem';

/**
 * Pokes for one stream within this window are merged: the first goes out at once, every later one
 * in the window becomes a single poke at its end. A poke only tells the client to pull, so one poke
 * stands for any number of changes, and a push of a hundred mutations does not queue a hundred events.
 */
export const POKE_WINDOW_MS = 250;

/** The client side of one stream, as the controller sees it. */
export interface StreamClient {
  /** The user the stream belongs to (streams are limited per user). */
  user: string;
  /**
   * The sites whose changes the client is told about, with its token checked again: null once the
   * token no longer signs the user in. Asked when the stream opens and at every heartbeat.
   */
  sites(): Promise<readonly string[] | null>;
  /**
   * Whether writes to the client are backing up (the socket has data it could not send). Nest waits
   * for a backed-up stream to drain before it writes the next event, so a client that stops reading
   * would otherwise keep every later event in memory.
   */
  backedUp(): boolean;
  /** Closes the connection of a client that stopped reading. */
  drop(): void;
  /**
   * Whether the connection has closed. Nest ends a stream when the request emits `close`, but it
   * starts listening only once the handler has returned: a client that left while the guards ran
   * (the token lookup) is never reported, so the stream checks for itself.
   */
  gone(): boolean;
}

interface Subscriber {
  /** The sites as last checked (see {@link StreamClient.sites}); replaced at every heartbeat. */
  sites: ReadonlySet<string>;
  pokes: Subject<void>;
  /** When the oldest change announced to this stream and not yet poked for was announced (ms). */
  announcedAt: number | undefined;
}

function sameSites(a: ReadonlySet<string>, b: readonly string[]): boolean {
  return a.size === b.length && b.every((s) => a.has(s));
}

/**
 * The notification streams of this instance (`GET /sync/stream`). Each stream is an Observable that
 * Nest writes as server-sent events and unsubscribes from when the connection closes; its teardown
 * removes the subscriber, so no closed connection is kept (F-35). Events:
 *
 * - `ready`, first, with `{ heartbeatMs }`, so the client knows how long silence may last;
 * - `poke` when a site of the stream changed (merged, see {@link POKE_WINDOW_MS});
 * - `heartbeat` every `STREAM_HEARTBEAT_MS` (Nest 10 cannot write SSE comments, so it is a named
 *   event, which clients that do not listen for it ignore).
 *
 * A stream whose client reads nothing for a whole heartbeat interval while writes back up is
 * dropped. Every stream ends when the application shuts down, so open streams never hold up
 * `app.close()` (F-35).
 *
 * Access is checked again at every heartbeat (task 3.3.4): a stream whose token no longer signs its
 * user in ends; one whose sites changed gets a poke, so the client pulls and learns them (the pull
 * lists them and the client drops a revoked site's rows). Between two checks a poke may still
 * follow a change of a site just revoked; a poke carries no data, and the pull it causes returns
 * none of that site. Two queries per stream and heartbeat (the token, then the sites), not per
 * change: pokes are filtered by the sites last checked. Each user has at most `STREAMS_PER_USER`
 * streams on this instance.
 */
@Injectable()
export class StreamService implements OnModuleDestroy {
  private readonly logger = new Logger(StreamService.name);
  private readonly subscribers = new Set<Subscriber>();
  private readonly shutdown = new Subject<void>();
  private closed = false;
  private readonly heartbeatMs: number;
  private readonly perUserLimit: number;
  /** Open streams of each user. */
  private readonly perUser = new Map<string, number>();

  constructor(
    config: ConfigService<EnvironmentVariables, true>,
    private readonly metrics: Metrics,
  ) {
    metrics.watchStreams(() => this.subscribers.size);
    this.heartbeatMs = config.get('STREAM_HEARTBEAT_MS', { infer: true });
    this.perUserLimit = config.get('STREAMS_PER_USER', { infer: true });
  }

  /** Open streams of one user on this instance. */
  countOf(user: string): number {
    return this.perUser.get(user) ?? 0;
  }

  /** Open streams. */
  get count(): number {
    return this.subscribers.size;
  }

  /**
   * The events of one client's stream. Nothing happens until Nest subscribes; the subscriber is
   * registered once the client's sites are known and removed on unsubscribe, completion or error.
   */
  events(client: StreamClient): Observable<MessageEvent> {
    if (this.closed) return EMPTY;
    // Taken now, before the response starts, so the refusal is still an answer (429), and given back
    // when the stream ends for any reason.
    this.reserve(client.user);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const left = this.countOf(client.user) - 1;
      if (left > 0) this.perUser.set(client.user, left);
      else this.perUser.delete(client.user);
    };
    // A connection that closed before the stream started opens nothing (see StreamClient.gone).
    return defer(() => (client.gone() ? EMPTY : from(client.sites()))).pipe(
      switchMap((sites) => (sites === null ? EMPTY : this.subscribe(sites, client))),
      // The Observable must not fail: Nest (10.4) writes its error's message to the client as an
      // `error` event and logs nothing, and the response has started, so no problem answer can be
      // sent. The stream ends instead, and the client reconnects with its backoff.
      catchError((err: unknown) => {
        // The log's error serializer keeps the message and the stack only: a query error object also
        // carries the query's parameters.
        this.logger.error({ event: 'stream.failed', err }, 'A notification stream failed');
        return EMPTY;
      }),
      takeUntil(this.shutdown),
      finalize(release),
    );
  }

  /** Counts one more stream of the user, or refuses it when the user has as many as allowed. */
  private reserve(user: string): void {
    const open = this.countOf(user);
    if (open >= this.perUserLimit) {
      this.logger.warn(
        { event: 'stream.refused', userId: user, open },
        'A user was refused a notification stream: as many as allowed are open',
      );
      throw new ProblemException(
        HttpStatus.TOO_MANY_REQUESTS,
        'TOO_MANY_REQUESTS',
        `At most ${this.perUserLimit} notification streams per user are open at once`,
        { limit: this.perUserLimit },
        Math.ceil(this.heartbeatMs / 1000),
      );
    }
    this.perUser.set(user, open + 1);
  }

  /**
   * Pokes every open stream of one of these sites; returns how many were poked. `announcedAt` is when
   * the change was announced (ms), for the delay until each poke is written.
   */
  notify(siteIds: readonly string[], announcedAt?: number): number {
    let poked = 0;
    for (const sub of this.subscribers) {
      if (siteIds.some((site) => sub.sites.has(site))) {
        if (announcedAt !== undefined) sub.announcedAt = Math.min(sub.announcedAt ?? announcedAt, announcedAt);
        sub.pokes.next();
        poked += 1;
      }
    }
    return poked;
  }

  /**
   * Pokes every open stream, whatever its sites: after notifications may have been missed (see
   * ChangeListener), each client pulls once and so learns of any change it was not told about.
   */
  pokeAll(): number {
    for (const sub of this.subscribers) sub.pokes.next();
    return this.subscribers.size;
  }

  /** Ends every stream (Nest then ends each response) and refuses new ones. */
  onModuleDestroy(): void {
    this.closed = true;
    this.shutdown.next();
    this.shutdown.complete();
  }

  private subscribe(sites: readonly string[], client: StreamClient): Observable<MessageEvent> {
    return new Observable<MessageEvent>((out) => {
      const sub: Subscriber = { sites: new Set(sites), pokes: new Subject<void>(), announcedAt: undefined };
      this.subscribers.add(sub);
      out.next({ type: 'ready', data: { heartbeatMs: this.heartbeatMs } });
      const pokes = sub.pokes
        .pipe(throttleTime(POKE_WINDOW_MS, asyncScheduler, { leading: true, trailing: true }))
        .subscribe(() => {
          out.next({ type: 'poke', data: {} });
          // One poke stands for every change announced since the last one: the oldest one's delay.
          if (sub.announcedAt !== undefined) {
            this.metrics.pokeDelay.observe(Math.max(0, Date.now() - sub.announcedAt) / 1000);
            sub.announcedAt = undefined;
          }
        });
      // Heartbeat ticks in a row with writes backed up; at two the client has read nothing for a
      // whole interval and is dropped, which closes the connection and so ends the subscription.
      let backedUpTicks = 0;
      let checking = false;
      const recheck = () => {
        if (checking) return;
        checking = true;
        client
          .sites()
          .then((next) => {
            checking = false;
            if (out.closed) return;
            if (next === null) {
              this.logger.log(
                { event: 'stream.token_invalid', userId: client.user },
                'A notification stream ended: its token is no longer valid',
              );
              out.complete();
              return;
            }
            if (!sameSites(sub.sites, next)) {
              sub.sites = new Set(next);
              sub.pokes.next();
            }
          })
          .catch((err: unknown) => {
            checking = false;
            // Access cannot be checked: the stream ends, the client reconnects and is checked anew.
            this.logger.error(
              { event: 'stream.access_check_failed', err },
              'A notification stream could not check its access',
            );
            out.complete();
          });
      };
      const heartbeats = interval(this.heartbeatMs).subscribe(() => {
        // A connection that closed without Nest noticing (see StreamClient.gone) ends its stream here.
        if (client.gone()) {
          out.complete();
          return;
        }
        backedUpTicks = client.backedUp() ? backedUpTicks + 1 : 0;
        if (backedUpTicks >= 2) client.drop();
        else if (backedUpTicks === 0) out.next({ type: 'heartbeat', data: {} });
        recheck();
      });
      return () => {
        heartbeats.unsubscribe();
        pokes.unsubscribe();
        sub.pokes.complete();
        this.subscribers.delete(sub);
      };
    });
  }
}
