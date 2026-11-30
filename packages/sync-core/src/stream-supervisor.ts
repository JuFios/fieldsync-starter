import { backoffDelay, type BackoffPolicy } from './backoff';
import type { SyncClock, TimerHandle } from './clock';
import { isUnauthorized, TransportError, type Transport } from './transport';

/** The stream was silent for three heartbeat intervals: the connection is taken for dead. */
class StreamSilent extends Error {
  constructor() {
    super('The notification stream went silent');
    this.name = 'StreamSilent';
  }
}

/** Heartbeat intervals of silence after which the stream is taken for dead and reopened. */
const SILENT_HEARTBEATS = 3;

/** What the stream tells the client it serves. */
export interface StreamEvents {
  /** The stream opened (`ready`, which says what was missed while it was closed) or poked: sync. */
  sync(): void;
  /** The server needs a newer app: retrying cannot help. Resolves once the client stopped syncing. */
  updateRequired(err: TransportError): Promise<void>;
  /** The server refused the credentials; the stream waits for a sync the server accepts. */
  unauthorized(err: TransportError): void;
}

export interface StreamOptions {
  stream: NonNullable<Transport['stream']>;
  clock: SyncClock;
  backoff: BackoffPolicy;
  random: () => number;
  /** How long the stream may take to open, until `ready` says how often heartbeats come. */
  openTimeoutMs: number;
  /** Aborted when the client stops syncing: the stream ends and is not reopened. */
  signal: AbortSignal;
}

/**
 * Keeps the notification stream open while the client lives. Every time it opens (`ready`) the
 * client syncs, which fetches what it missed while it was closed; every poke syncs again. A stream
 * silent for {@link SILENT_HEARTBEATS} heartbeat intervals (a dead connection a proxy keeps) is
 * aborted. Whatever ends it, it is reopened after a backoff delay, which restarts once a stream
 * opens; a refusal of the credentials waits for a sync the server accepts instead, and an answer
 * telling the client to update stops it.
 */
export class StreamSupervisor {
  /** The watchdog and the reconnect delay, cleared on dispose. */
  private readonly timers = new Set<TimerHandle>();
  private readonly credentialWaiters = new Set<() => void>();
  /** Syncs the server accepted, counted so a refusal can be told older than one of them. */
  private acceptedSyncs = 0;

  constructor(
    private readonly options: StreamOptions,
    private readonly events: StreamEvents,
  ) {}

  /** A sync was accepted: the credentials work, and whatever waited for that goes on. */
  credentialsAccepted(): void {
    this.acceptedSyncs += 1;
    for (const done of [...this.credentialWaiters]) done();
  }

  dispose(): void {
    for (const timer of this.timers) this.options.clock.clearTimeout(timer);
    this.timers.clear();
  }

  async run(): Promise<void> {
    const { stream, signal, backoff, random } = this.options;
    let failures = 0;
    while (!signal.aborted) {
      const controller = new AbortController();
      const onStop = () => controller.abort();
      signal.addEventListener('abort', onStop, { once: true });
      let silenceMs = this.options.openTimeoutMs;
      let watchdog: TimerHandle | undefined;
      let silent = false;
      const arm = () => {
        if (watchdog) this.untrack(watchdog);
        if (!Number.isFinite(silenceMs)) return;
        watchdog = this.track(() => {
          silent = true;
          controller.abort();
        }, silenceMs);
      };
      arm();
      const acceptedBefore = this.acceptedSyncs;
      let failure: unknown;
      try {
        await stream(
          (event) => {
            if (event.type === 'ready') {
              silenceMs = SILENT_HEARTBEATS * event.heartbeatMs;
              failures = 0;
              this.events.sync();
            } else if (event.type === 'poke') {
              this.events.sync();
            }
            arm();
          },
          { signal: controller.signal },
        );
      } catch (err) {
        // An answer of the server says more than the silence that may have aborted the stream meanwhile.
        failure = silent && !(err instanceof TransportError) ? new StreamSilent() : err;
      } finally {
        if (watchdog) this.untrack(watchdog);
        signal.removeEventListener('abort', onStop);
      }
      if (signal.aborted) return;
      if (failure instanceof TransportError && failure.code === 'CLIENT_UPDATE_REQUIRED') {
        // An idle client may make no other request: this answer is how it learns of it.
        await this.events.updateRequired(failure);
        return;
      }
      // A refusal older than a sync the server accepted since is stale: reconnect as after any failure.
      if (isUnauthorized(failure) && this.acceptedSyncs === acceptedBefore) {
        // Reconnecting cannot help: the stream opens again, without a delay, once a sync is accepted.
        this.events.unauthorized(failure as TransportError);
        await this.untilCredentialsAccepted();
        failures = 0;
        continue;
      }
      // The server holds no stream for this client (the user has as many open as it allows): no poke
      // will say when to pull, so every attempt to reopen pulls, until one opens.
      if (failure instanceof TransportError && failure.status === 429) this.events.sync();
      const retryAfterMs = failure instanceof TransportError ? (failure.retryAfterSeconds ?? 0) * 1000 : 0;
      const delay = backoffDelay(failures, backoff, random, retryAfterMs);
      failures += 1;
      await this.wait(delay);
    }
  }

  /** Resolves after `ms`, or once the client stops; the listener goes with the wait. */
  private wait(ms: number): Promise<void> {
    const { signal } = this.options;
    return new Promise<void>((resolve) => {
      const done = () => {
        signal.removeEventListener('abort', done);
        resolve();
      };
      this.track(done, ms);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  /** Resolves once a sync succeeds after the server refused the credentials, or the client stops. */
  private untilCredentialsAccepted(): Promise<void> {
    const { signal } = this.options;
    return new Promise<void>((resolve) => {
      const done = () => {
        signal.removeEventListener('abort', done);
        this.credentialWaiters.delete(done);
        resolve();
      };
      this.credentialWaiters.add(done);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  private track(callback: () => void, ms: number): TimerHandle {
    const handle = this.options.clock.setTimeout(() => {
      this.timers.delete(handle);
      callback();
    }, ms);
    this.timers.add(handle);
    return handle;
  }

  private untrack(handle: TimerHandle): void {
    this.options.clock.clearTimeout(handle);
    this.timers.delete(handle);
  }
}
