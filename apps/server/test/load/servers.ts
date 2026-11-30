import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, type WriteStream } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

/** The server's directory: `dist/main.js` and `dist/database/migrate.js` are run from here. */
export const SERVER_DIR = join(__dirname, '..', '..', '..');

/** A port no process listens on now. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port')),
      );
    });
  });
}

/** Runs the migration command of the built server against `databaseUrl`. */
export function migrate(databaseUrl: string, log: WriteStream): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['dist/database/migrate.js'], {
      cwd: SERVER_DIR,
      env: { PATH: process.env.PATH, DATABASE_URL: databaseUrl },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`migrate exited with ${code}`))));
  });
}

/**
 * One server process (`node dist/main.js`) on fixed ports, which can be killed with SIGKILL in the
 * middle of its work and started again on the same ports, as a crashed instance restarted by its
 * process manager.
 */
export class ServerProcess {
  private child: ChildProcess | undefined;
  private readonly log: WriteStream;

  private constructor(
    readonly name: string,
    readonly port: number,
    readonly metricsPort: number,
    private readonly env: Record<string, string>,
    logFile: string,
  ) {
    this.log = createWriteStream(logFile, { flags: 'a' });
  }

  static async start(name: string, env: Record<string, string>, logFile: string): Promise<ServerProcess> {
    const server = new ServerProcess(name, await freePort(), await freePort(), env, logFile);
    await server.run();
    return server;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** Starts the process and resolves once it is ready (`/health/ready` answers 200). */
  async run(): Promise<void> {
    const child = spawn(process.execPath, ['dist/main.js'], {
      cwd: SERVER_DIR,
      env: {
        PATH: process.env.PATH,
        ...this.env,
        PORT: String(this.port),
        METRICS_PORT: String(this.metricsPort),
        METRICS_HOST: '127.0.0.1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdout?.pipe(this.log, { end: false });
    child.stderr?.pipe(this.log, { end: false });
    let exited: number | null | undefined;
    child.once('exit', (code) => (exited = code));
    for (let attempt = 0; attempt < 300; attempt += 1) {
      if (exited !== undefined) throw new Error(`server ${this.name} exited with ${exited} while starting`);
      const ready = await fetch(`${this.url}/health/ready`).then(
        (res) => res.ok,
        () => false,
      );
      if (ready) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`server ${this.name} did not become ready`);
  }

  /** Kills the process at once (no shutdown hooks run) and waits until it is gone. */
  async kill(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      child.kill('SIGKILL');
    });
  }

  /** Shuts the process down as an orchestrator does (SIGTERM) and waits for it to exit. */
  async stop(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const force = setTimeout(() => child.kill('SIGKILL'), 15_000);
      child.once('exit', () => {
        clearTimeout(force);
        resolve();
      });
      child.kill('SIGTERM');
    });
  }

  /** The Prometheus text of this process. */
  async metrics(): Promise<string> {
    const res = await fetch(`http://127.0.0.1:${this.metricsPort}/metrics`);
    if (!res.ok) throw new Error(`metrics of ${this.name} answered ${res.status}`);
    return res.text();
  }

  close(): void {
    this.log.end();
  }
}
