import { EventEmitter } from 'node:events';
import { REJECTION_CODES } from '@fieldsync/sync-core';
import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NextFunction, Request, Response } from 'express';
import { DataSource } from 'typeorm';
import { Db } from '../../src/database/db';
import { Metrics, MetricsServer } from '../../src/observability/metrics';

/** The value of one series in the registry's text, or undefined when it is not there. */
async function valueOf(metrics: Metrics, series: string): Promise<number | undefined> {
  const line = (await metrics.registry.metrics()).split('\n').find((l) => l.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
}

/** An Express request and response in memory: the test emits the response's events. */
function exchange(route: string | undefined, statusCode: number) {
  const req = { method: 'POST', route: route === undefined ? undefined : { path: route } } as unknown as Request;
  const res = Object.assign(new EventEmitter(), { statusCode, writableFinished: false }) as unknown as Response &
    EventEmitter & { writableFinished: boolean };
  return { req, res };
}

describe('Metrics', () => {
  let metrics: Metrics;
  let tx: jest.Mock;

  beforeEach(async () => {
    tx = jest.fn();
    const moduleRef = await Test.createTestingModule({
      providers: [
        Metrics,
        { provide: Db, useValue: { tx } },
        { provide: DataSource, useValue: { isInitialized: false } },
      ],
    }).compile();
    metrics = moduleRef.get(Metrics);
  });

  afterEach(() => jest.useRealTimers());

  describe('mutationHandled', () => {
    it('counts each outcome, and a rejection under its code', async () => {
      metrics.mutationHandled('applied');
      metrics.mutationHandled('rejected', 'NOT_FOUND');
      metrics.mutationHandled('duplicate');
      expect({
        applied: await valueOf(metrics, 'fieldsync_mutations_total{outcome="applied"}'),
        rejected: await valueOf(metrics, 'fieldsync_mutations_total{outcome="rejected"}'),
        duplicate: await valueOf(metrics, 'fieldsync_mutations_total{outcome="duplicate"}'),
        notFound: await valueOf(metrics, 'fieldsync_mutations_rejected_total{code="NOT_FOUND"}'),
      }).toEqual({ applied: 1, rejected: 1, duplicate: 1, notFound: 1 });
    });

    // A series that appears at 1 has no increase, so an alert on the first INTERNAL rejection
    // (ops/prometheus/alerts.yml) would never fire.
    it('exports every rejection code from 0, before its first rejection', async () => {
      const exported = await Promise.all(
        REJECTION_CODES.map((code) => valueOf(metrics, `fieldsync_mutations_rejected_total{code="${code}"}`)),
      );
      expect(exported).toEqual(REJECTION_CODES.map(() => 0));
    });
  });

  describe('httpMiddleware', () => {
    const count = (labels: string) => valueOf(metrics, `fieldsync_http_request_duration_seconds_count{${labels}}`);

    it('times an answered request once, under its route template and status class', async () => {
      const { req, res } = exchange('/sync/push', 201);
      const next = jest.fn() as NextFunction;
      metrics.httpMiddleware()(req, res, next);
      expect(next).toHaveBeenCalled();
      res.writableFinished = true;
      res.emit('finish');
      res.emit('close');
      expect(await count('route="/sync/push",method="POST",status_class="2xx"')).toBe(1);
    });

    it('times a request whose connection closed before the answer as aborted', async () => {
      const { req, res } = exchange('/sync/push', 200);
      metrics.httpMiddleware()(req, res, jest.fn());
      res.emit('close');
      expect(await count('route="/sync/push",method="POST",status_class="aborted"')).toBe(1);
    });

    it('labels a request no route matched as unmatched, and does not time notification streams', async () => {
      const unmatched = exchange(undefined, 404);
      const stream = exchange('/sync/stream', 200);
      for (const { req, res } of [unmatched, stream]) {
        metrics.httpMiddleware()(req, res, jest.fn());
        res.writableFinished = true;
        res.emit('finish');
      }
      expect(await count('route="unmatched",method="POST",status_class="4xx"')).toBe(1);
      expect((await metrics.registry.metrics()).includes('route="/sync/stream"')).toBe(false);
    });
  });

  describe('figures of the database', () => {
    const stats = { head: '12', floor: '4', log_bytes: '8192', queue: 0.25, xmin_age: 3, dead: { change_log: 7 } };

    it('reads them once per scrape and shows them', async () => {
      tx.mockImplementation((fn: (c: { query: jest.Mock }) => unknown) =>
        fn({
          query: jest
            .fn()
            .mockResolvedValueOnce({ rows: [] })
            .mockResolvedValueOnce({ rows: [stats] }),
        }),
      );
      expect({
        entries: await valueOf(metrics, 'fieldsync_change_log_entries'),
        dead: await valueOf(metrics, 'fieldsync_table_dead_tuples{table="change_log"}'),
        clients: await valueOf(metrics, 'fieldsync_table_dead_tuples{table="clients"}'),
        queue: await valueOf(metrics, 'fieldsync_notification_queue_usage_ratio'),
      }).toEqual({ entries: 8, dead: 7, clients: 0, queue: 0.25 });
      // One read per scrape, however many gauges show its figures (each valueOf above is a scrape).
      expect(tx).toHaveBeenCalledTimes(4);
    });

    it('counts a failed read and still answers', async () => {
      tx.mockRejectedValue(new Error('connection refused'));
      const text = await metrics.registry.metrics();
      expect(text).toContain('fieldsync_metrics_collect_errors_total{source="database"} 1');
      expect(text).toContain('fieldsync_mutations_total');
    });

    it('gives up on a read that waits longer than 2 s, the wait for a connection included', async () => {
      jest.useFakeTimers();
      tx.mockReturnValue(new Promise(() => undefined));
      const scrape = metrics.registry.metrics();
      await jest.advanceTimersByTimeAsync(2_000);
      expect(await scrape).toContain('fieldsync_metrics_collect_errors_total{source="database"} 1');
    });
  });
});

describe('MetricsServer', () => {
  let server: MetricsServer;

  beforeEach(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const moduleRef = await Test.createTestingModule({
      providers: [
        MetricsServer,
        Metrics,
        { provide: Db, useValue: { tx: () => Promise.reject(new Error('no database')) } },
        { provide: DataSource, useValue: { isInitialized: false } },
        {
          provide: ConfigService,
          useValue: { get: (key: string) => ({ METRICS_PORT: 0, METRICS_HOST: '127.0.0.1' })[key] },
        },
      ],
    }).compile();
    server = moduleRef.get(MetricsServer);
    await server.onApplicationBootstrap();
  });

  afterEach(async () => {
    await server.onModuleDestroy();
    jest.restoreAllMocks();
  });

  it('serves the registry at GET /metrics in the Prometheus text format', async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/plain; version=0\.0\.4/);
    expect(await res.text()).toContain('# TYPE fieldsync_mutations_total counter');
  });

  it('answers anything else with 404', async () => {
    expect((await fetch(`http://127.0.0.1:${server.port}/`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${server.port}/metrics`, { method: 'POST' })).status).toBe(404);
  });

  it('stops listening when the application shuts down', async () => {
    const port = server.port;
    await server.onModuleDestroy();
    expect(server.port).toBeUndefined();
    await expect(fetch(`http://127.0.0.1:${port}/metrics`)).rejects.toThrow();
  });
});
