/* eslint-disable no-console -- a command-line entry point: the report goes to stdout, progress to stderr */
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { Command, InvalidArgumentError, Option } from '@commander-js/extra-typings';
import type { LoadReport } from './run';

/**
 * Profiles: `full` for the numbers of the README, `smoke` for CI. Both fail only on what is wrong
 * whatever the machine (missing SSE delivery, divergence, 5xx, failed connections); latency is reported.
 */
const PROFILES = {
  full: { clients: 250, durationMs: 120_000 },
  smoke: { clients: 200, durationMs: 20_000 },
} as const;

function integer(min: number, what: string): (value: string) => number {
  return (value) => {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < min)
      throw new InvalidArgumentError(`${what} must be an integer of at least ${min}`);
    return n;
  };
}

const program = new Command('load')
  .description(
    'Load scenario: simulated sync clients against two server instances on one Postgres database, with ' +
      'disconnections, lost listening connections and a killed instance; checks SSE delivery and convergence.',
  )
  .addOption(
    new Option('--profile <name>', 'full (README numbers) or smoke (CI)').choices(['full', 'smoke']).default('full'),
  )
  .option('--clients <n>', "simulated clients, at least 200 (default: the profile's)", integer(200, '--clients'))
  .option('--duration <s>', "seconds the clients act (default: the profile's)", integer(10, '--duration'))
  .option('--pause <ms>', 'mean pause between two actions of one client', integer(100, '--pause'), 3_000)
  .option('--seed <n>', 'fixes the plan of actions and failures', integer(0, '--seed'), 20_261_130)
  .option('--threads <n>', 'threads the clients are spread over (default: half of the cores)', integer(1, '--threads'))
  .option('--report <file>', 'also write the report as JSON to this file')
  .option('--keep-database', "keep the run's database afterwards", false)
  .showHelpAfterError();

function print(report: LoadReport): void {
  const q = (x: { count: number; p50?: number | undefined; p95?: number | undefined; p99?: number | undefined }) =>
    `p50 ${x.p50 ?? '-'} ms, p95 ${x.p95 ?? '-'} ms, p99 ${x.p99 ?? '-'} ms (${x.count})`;
  console.log(
    [
      `setup: ${Object.entries(report.setup)
        .map(([k, v]) => `${k} ${v}`)
        .join(', ')}`,
      `mutations: ${report.mutationsQueued} queued by clients (${report.throughputPerSecond}/s); server outcomes ${JSON.stringify(report.outcomes)}`,
      `rejections by code: ${JSON.stringify(report.rejectionsByCode)}`,
      `delivery, write to another client, end to end: steady ${q(report.delivery.endToEnd.steady)}; online readers ${q(report.delivery.endToEnd.live)}; all ${q(report.delivery.endToEnd.all)}`,
      `delivery, server: commit to poke ${q(report.delivery.server.pokeDelay)}; write to pull ${q(report.delivery.server.pullDelay)}`,
      `change log: ${report.log.entries ?? '-'} entries, ${report.log.bytes ?? '-'} bytes`,
      `full reloads: resets ${JSON.stringify(report.reloads.resets)}, snapshots started ${report.reloads.snapshots}`,
      `failures injected: ${report.failures.offlinePeriods} offline periods, ${report.failures.listenerTerminated} listening sessions terminated, one instance killed`,
      `errors: ${report.errors.serverErrors} 5xx and ${report.errors.network} failed connections outside the kill window, ${report.errors.inKillWindow} inside it; statuses ${JSON.stringify(report.errors.statuses)}`,
      `harness (the busiest of ${report.harness.threads} client threads, while the clients acted): busy ${report.harness.busiestThreadPercent} % of the time; event-loop delay p50 ${report.harness.eventLoopDelayMs.p50} ms, p95 ${report.harness.eventLoopDelayMs.p95} ms, p99 ${report.harness.eventLoopDelayMs.p99} ms, max ${report.harness.eventLoopDelayMs.max} ms`,
      `convergence: ${report.convergence.divergent === 0 ? 'every client holds the server state' : `${report.convergence.divergent} clients diverge`} after ${report.convergence.ms} ms`,
      report.passed ? 'PASSED' : `FAILED:\n  - ${report.problems.join('\n  - ')}`,
    ].join('\n'),
  );
}

async function main(): Promise<number> {
  program.parse();
  const opts = program.opts();
  const profile = PROFILES[opts.profile];
  if (existsSync('.env')) process.loadEnvFile();
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error(
      'load: DATABASE_URL is not set. Start Postgres (docker compose up -d postgres) and set it, see the README.',
    );
    return 2;
  }
  const { defaultClientThreads, runLoad } = await import('./run');
  const report = await runLoad(
    {
      clients: opts.clients ?? profile.clients,
      durationMs: (opts.duration ?? profile.durationMs / 1000) * 1000,
      meanPauseMs: opts.pause,
      seed: opts.seed,
      databaseUrl,
      convergeTimeoutMs: 120_000,
      keepDatabase: opts.keepDatabase,
      threads: opts.threads ?? defaultClientThreads(),
    },
    (line) => console.error(`load: ${line}`),
  );
  print(report);
  if (opts.report !== undefined) await writeFile(opts.report, `${JSON.stringify(report, null, 2)}\n`);
  return report.passed ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error('load: failed:', err instanceof Error ? (err.stack ?? err.message) : err);
    process.exit(1);
  },
);
