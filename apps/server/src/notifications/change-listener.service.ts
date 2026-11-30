import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Client, type Notification } from 'pg';
import { CHANGES_CHANNEL, decodeNotice } from './change-notifications';
import type { EnvironmentVariables } from '../config/config';
import { withLogContext } from '../common/logging';
import { Metrics } from '../observability/metrics';
import { StreamService } from './stream.service';

/** Shown in pg_stat_activity, so the listening session can be told apart from the pool's. */
export const LISTENER_APPLICATION_NAME = 'fieldsync-server-listen';

/** First delay before connecting again after the connection was lost; it doubles per failure. */
const RECONNECT_BASE_MS = 250;
/** Longest delay before connecting again. */
const RECONNECT_CAP_MS = 10_000;

/**
 * Fans changes out to the notification streams of this instance, whichever instance applied them:
 * every mutation announces the sites it changed on {@link CHANGES_CHANNEL} in its own transaction,
 * and this service LISTENs on a connection of its own (not a pooled one: LISTEN belongs to a
 * session; node-postgres, "Client") and pokes the local streams of each site announced.
 *
 * Notifications sent while no connection listens are lost. So after every connection, the first
 * one included, every local stream is poked once, and each client pulls and learns of whatever it
 * missed; a poke carries no data, so a needless one costs one pull. The connection is replaced when
 * it reports an error or ends, and when a periodic `SELECT 1` fails or takes longer than the
 * interval (a connection a network device dropped silently reports nothing until it is used).
 * Reconnecting waits with a full-jitter exponential backoff. A connection cannot be reused once it
 * ended (node-postgres), so each attempt is a new Client.
 *
 * The listening session never opens a transaction, so it never holds back the cleanup of the
 * notification queue (PostgreSQL, NOTIFY).
 */
@Injectable()
export class ChangeListener implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ChangeListener.name);
  private readonly url: string;
  private readonly checkMs: number;
  private client: Client | undefined;
  private connected = false;
  private stopping = false;
  private failures = 0;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private checkTimer: NodeJS.Timeout | undefined;
  /** Whether a connection listened before: the next one is a reconnection. */
  private listenedBefore = false;

  constructor(
    config: ConfigService<EnvironmentVariables, true>,
    private readonly streams: StreamService,
    private readonly metrics: Metrics,
  ) {
    metrics.watchListener(() => this.connected);
    this.url = config.get('DATABASE_URL', { infer: true });
    this.checkMs = config.get('LISTEN_HEALTHCHECK_MS', { infer: true });
  }

  /** Whether a connection is listening now. */
  get listening(): boolean {
    return this.connected;
  }

  /**
   * Connects before the application starts serving. A failure does not stop the start-up (the
   * database answered the migration check a moment ago): the service keeps trying, and readiness
   * says it is not listening meanwhile.
   */
  async onModuleInit(): Promise<void> {
    await this.connect();
  }

  /** Stops listening and trying, and closes the connection, before the database pool closes. */
  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.checkTimer);
    const client = this.client;
    this.client = undefined;
    this.connected = false;
    await client?.end().catch(() => undefined);
  }

  private connect(): Promise<void> {
    return withLogContext({ task: 'listen' }, () => this.attempt());
  }

  private async attempt(): Promise<void> {
    if (this.stopping) return;
    const client = new Client({
      connectionString: this.url,
      application_name: LISTENER_APPLICATION_NAME,
      keepAlive: true,
      // Bound the connection attempt and the periodic check, so a server that stopped answering
      // is noticed instead of waited for.
      connectionTimeoutMillis: this.checkMs,
      query_timeout: this.checkMs,
    });
    this.client = client;
    client.on('notification', (message) => this.onNotification(message));
    client.on('error', (err) => this.lose(client, err));
    client.on('end', () => this.lose(client));
    try {
      await client.connect();
      await client.query(`LISTEN ${CHANGES_CHANNEL}`);
    } catch (err) {
      this.lose(client, err);
      return;
    }
    if (this.client !== client || this.stopping) {
      // Lost or shut down while connecting: that path has already cleaned up.
      await client.end().catch(() => undefined);
      return;
    }
    this.connected = true;
    this.failures = 0;
    if (this.listenedBefore) this.metrics.listenReconnects.inc();
    this.listenedBefore = true;
    this.checkTimer = setInterval(() => this.check(client), this.checkMs);
    const poked = this.streams.pokeAll();
    this.logger.log({ event: 'listen.connected', poked }, 'Listening for changes; every stream was poked');
  }

  private check(client: Client): void {
    client.query('SELECT 1').catch((err: unknown) => this.lose(client, err));
  }

  /** The connection failed or ended: forget it and, unless shutting down, connect again later. */
  private lose(client: Client, err?: unknown): void {
    if (this.client !== client) return;
    this.client = undefined;
    this.connected = false;
    clearInterval(this.checkTimer);
    // A failed client may still emit; nobody listens to it any more, and an unhandled 'error' event
    // would end the process.
    client.removeAllListeners();
    client.on('error', () => undefined);
    void client.end().catch(() => undefined);
    if (this.stopping) return;
    this.failures += 1;
    const delay = Math.random() * Math.min(RECONNECT_CAP_MS, RECONNECT_BASE_MS * 2 ** Math.min(this.failures - 1, 16));
    withLogContext({ task: 'listen' }, () =>
      this.logger.warn(
        {
          event: 'listen.lost',
          error: err instanceof Error ? err.message : undefined,
          failures: this.failures,
          retryInMs: Math.round(delay),
        },
        'The connection that listens for changes was lost; connecting again',
      ),
    );
    this.reconnectTimer = setTimeout(() => void this.connect(), delay);
  }

  private onNotification(message: Notification): void {
    if (message.channel !== CHANGES_CHANNEL || message.payload === undefined) return;
    const notice = decodeNotice(message.payload);
    if (notice === undefined) {
      this.logger.warn({ event: 'listen.unknown_notice' }, 'A notification this server cannot read was ignored');
      return;
    }
    this.metrics.notifications.inc();
    this.streams.notify([notice.siteId], notice.at);
  }
}
