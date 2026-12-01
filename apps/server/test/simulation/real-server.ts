import { Catch, HttpException, type ArgumentsHost, type INestApplication } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import {
  SIM_RETENTION_MS,
  type Fixtures,
  type ResetOptions,
  type ServerError,
  type SimRequest,
  type SimResponse,
  type SimServer,
  type StoredRow,
} from '@fieldsync/sim';
import type { EntityName, Row } from '@fieldsync/sync-core';
import { createHash } from 'node:crypto';
import { Agent, type Server } from 'node:http';
import { Pool } from 'pg';
import request from 'supertest';
import { APP_OPTIONS, configureApp } from '../../src/app.factory';
import { RATE_LIMITS_OFF } from '../support/app';
import { ProblemFilter } from '../../src/common/problem';
import { AppModule } from '../../src/app.module';
import { Clock } from '../../src/sync/clock';
import { GcService } from '../../src/sync/gc.service';

/** The application's own tables, in an order TRUNCATE accepts (it truncates them all at once anyway). */
const TABLES = ['mutation_results', 'clients', 'change_log', 'entities', 'user_sites', 'users', 'sites'];

/** The supertest method for an HTTP method of the sync client (it sends GET and POST only). */
function methodOf(method: string): 'get' | 'post' {
  const lower = method.toLowerCase();
  if (lower !== 'get' && lower !== 'post') throw new Error(`the simulation does not send ${method} requests`);
  return lower;
}

/** A Clock whose time source the simulation swaps for each run. */
class SimulatedClock extends Clock {
  source: () => number = () => {
    throw new Error('the simulated clock was read before a run set its time source');
  };

  now(): Date {
    return new Date(this.source());
  }
}

/** Records the class and code of every exception a request raises, then answers like Nest does. */
@Catch()
class RecordingExceptionFilter extends ProblemFilter {
  constructor(
    adapterHost: HttpAdapterHost,
    private readonly sink: (error: ServerError) => void,
  ) {
    super(adapterHost);
  }

  override catch(exception: unknown, host: ArgumentsHost): void {
    const name = exception instanceof Error ? exception.constructor.name : typeof exception;
    const code = (exception as { code?: unknown } | null)?.code;
    // HTTP exceptions are deliberate answers (401, 400); only unexpected errors matter for signatures.
    if (!(exception instanceof HttpException)) {
      this.sink(typeof code === 'string' ? { name, code } : { name });
    }
    super.catch(exception, host);
  }
}

/** One instance of the application: its HTTP server and the kept-alive connection the binding uses. */
interface Instance {
  app: INestApplication;
  httpServer: Server;
  /**
   * One kept-alive connection for every request. superagent's default (`agent: false`) opens a
   * connection per request, and each closed one waits in TIME_WAIT (30 s on macOS): a long search
   * would run out of ephemeral ports. Requests are sequential, so one socket is enough.
   */
  agent: Agent;
}

/**
 * The real server on a real database, as a {@link SimServer}: the production AppModule with only the
 * Clock replaced and the production app settings, called over real HTTP through supertest. Data
 * is reset between runs with TRUNCATE ... RESTART IDENTITY and a zero log head and floor, so versions start at 1 for every run and
 * the physical row order is the same in every run of a seed.
 *
 * A profile may ask for two instances on the database (see `ResetOptions`): a second application
 * is started then, with the same clock, and requests and GC runs alternate between the instances in
 * a fixed order, so a run of a seed still replays exactly.
 */
export class RealServer implements SimServer {
  private errors: ServerError[] = [];
  /** Instances serving the current run, and the turn of the next request. */
  private active = 1;
  private turn = 0;

  private constructor(
    private readonly instances: Instance[],
    private readonly databaseUrl: string,
    private readonly clock: SimulatedClock,
    /** Direct connection for fixtures and the oracle, independent of the server's data layer. */
    private readonly db: Pool,
  ) {}

  /** The first instance's application, for tests of the binding itself. */
  get app(): INestApplication {
    return this.first.app;
  }

  /** The first instance's HTTP server, for tests of the binding itself. */
  get httpServer(): Server {
    return this.first.httpServer;
  }

  private get first(): Instance {
    const [first] = this.instances;
    if (!first) throw new Error('the simulation server has no instance');
    return first;
  }

  /** The instance whose turn it is. */
  private next(): Instance {
    const instance = this.instances[this.turn % this.active] ?? this.first;
    this.turn += 1;
    return instance;
  }

  static async start(databaseUrl: string): Promise<RealServer> {
    const clock = new SimulatedClock();
    // The filters are created before the server object, so they reach it through this holder.
    const holder: { server?: RealServer } = {};
    const instance = await startInstance(databaseUrl, clock, (error) => holder.server?.errors.push(error));
    const db = new Pool({ connectionString: databaseUrl, max: 2, application_name: 'fieldsync-sim' });
    db.on('error', () => undefined);
    const server = new RealServer([instance], databaseUrl, clock, db);
    holder.server = server;
    return server;
  }

  async reset(fixtures: Fixtures, now: () => number, options: ResetOptions = {}): Promise<void> {
    this.clock.source = now;
    this.errors = [];
    const wanted = options.instances ?? 1;
    while (this.instances.length < wanted) {
      this.instances.push(await startInstance(this.databaseUrl, this.clock, (error) => this.errors.push(error)));
    }
    this.active = wanted;
    this.turn = 0;
    await this.db.query(`TRUNCATE ${TABLES.join(', ')} RESTART IDENTITY`);
    await this.db.query('UPDATE log_head SET version = 0');
    await this.db.query('UPDATE log_floor SET version = 0');
    for (const site of fixtures.sites) {
      await this.db.query('INSERT INTO sites (id, name) VALUES ($1, $2)', [site.id, site.name]);
    }
    for (const user of fixtures.users) {
      await this.db.query('INSERT INTO users (id, name, role, token_hash) VALUES ($1, $2, $3, $4)', [
        user.id,
        user.name,
        user.role,
        createHash('sha256').update(user.token, 'utf8').digest(),
      ]);
      for (const site of user.sites) {
        await this.db.query('INSERT INTO user_sites (user_id, site_id) VALUES ($1, $2)', [user.id, site]);
      }
    }
  }

  async send(simRequest: SimRequest): Promise<SimResponse> {
    this.errors = [];
    const instance = this.next();
    const client = request(instance.httpServer);
    const res = await client[methodOf(simRequest.method)](simRequest.path)
      .agent(instance.agent)
      .set(simRequest.headers)
      // Every status is an answer for the simulation, not an error of the request.
      .ok(() => true)
      .send(simRequest.body);
    const serverErrors = this.errors;
    this.errors = [];
    const contentType = res.headers['content-type'];
    return { status: res.status, contentType, body: res.text, serverErrors };
  }

  async compact(): Promise<number> {
    return (await this.next().app.get(GcService).collect()).log;
  }

  async handledMutations(): Promise<Map<string, number>> {
    const { rows } = await this.db.query<{ client_id: string; last_mutation_id: string }>(
      `SELECT client_id, last_mutation_id FROM clients`,
    );
    return new Map(rows.map((r) => [r.client_id, Number(r.last_mutation_id)]));
  }

  async setAccess(userId: string, sites: readonly string[]): Promise<void> {
    const c = await this.db.connect();
    try {
      await c.query('BEGIN');
      await c.query('DELETE FROM user_sites WHERE user_id = $1', [userId]);
      await c.query('INSERT INTO user_sites (user_id, site_id) SELECT $1, unnest($2::uuid[])', [userId, sites]);
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }

  async liveRows(): Promise<StoredRow[]> {
    const { rows } = await this.db.query<{ entity: EntityName; id: string; site_id: string; data: Row }>(
      `SELECT entity, id, site_id, data FROM entities WHERE NOT deleted ORDER BY entity, id`,
    );
    return rows.map((r) => ({ entity: r.entity, id: r.id, siteId: r.site_id, data: r.data }));
  }

  async close(): Promise<void> {
    await this.db.end();
    for (const instance of this.instances) {
      instance.agent.destroy();
      await instance.app.close();
    }
  }
}

/**
 * Starts one instance of the application on the database, with the simulation's clock, settings and
 * exception recording, listening on a loopback port of its own.
 */
async function startInstance(
  databaseUrl: string,
  clock: SimulatedClock,
  sink: (error: ServerError) => void,
): Promise<Instance> {
  const env = {
    DATABASE_URL: databaseUrl,
    SEED_DEMO: 'false',
    // The simulation runs the GC itself (compact steps); keep the timer from firing during a long
    // local search.
    GC_INTERVAL_MS: String(2_147_483_647),
    CHANGELOG_RETENTION_SECONDS: String(SIM_RETENTION_MS / 1000),
    MUTATION_RESULT_RETENTION_SECONDS: String(SIM_RETENTION_MS / 1000),
    DB_POOL_MAX: '4',
    LOG_LEVEL: 'silent',
    METRICS_PORT: '0',
    // Requests of the simulation come in real milliseconds, however much virtual time passes.
    ...RATE_LIMITS_OFF,
  };
  const moduleRef = await Test.createTestingModule({ imports: [await AppModule.forRoot(env)] })
    .overrideProvider(Clock)
    .useValue(clock)
    .compile();
  const app = configureApp(
    moduleRef.createNestApplication<NestExpressApplication>({ ...APP_OPTIONS, logger: false, abortOnError: false }),
  );
  app.useGlobalFilters(new RecordingExceptionFilter(app.get(HttpAdapterHost), sink));
  // The binding's own client is the only one, and it keeps one connection alive between requests.
  // Without this, Node closes that connection after keepAliveTimeout of idleness, and a request sent
  // as it closes fails with ECONNRESET. 0 disables the timeout (Node's http.Server documentation).
  app.getHttpServer().keepAliveTimeout = 0;
  try {
    // Listening once keeps the server under our control: supertest binds a server that is not
    // listening to a new ephemeral port for every request and closes it afterwards.
    await app.listen(0, '127.0.0.1');
  } catch (err) {
    await app.close();
    throw err;
  }
  return { app, httpServer: app.getHttpServer(), agent: new Agent({ keepAlive: true, maxSockets: 1 }) };
}
