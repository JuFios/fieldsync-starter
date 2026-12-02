import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '@fieldsync/sync-core';
import request from 'supertest';
import { LogCapture, type LogRecord } from '../support/log-capture';
import { describeWithDb, useIntegration } from '../support/integration';

const WEB = 'https://app.example.com';

/**
 * Every request is named in its answer and ends with exactly one record under that name, a request
 * refused before any route (its body could not be read) included.
 */
describeWithDb('the final record of a request', () => {
  const log = new LogCapture();
  const ctx = useIntegration({ LOG_LEVEL: 'info', JSON_BODY_LIMIT_BYTES: '1048576', CORS_ORIGINS: WEB }, log);

  /** Sends a push body as it is, from the web application's origin. */
  async function push(body: string): Promise<{ res: request.Response; records: LogRecord[] }> {
    const tech = await ctx.fixtures.technician(await ctx.fixtures.site());
    const res = await request(ctx.server.app.getHttpServer() as Server)
      .post('/sync/push')
      .set(PROTOCOL_HEADER, String(PROTOCOL_VERSION))
      .set('origin', WEB)
      .set('authorization', `Bearer ${tech.token}`)
      .set('content-type', 'application/json')
      .send(body);
    const id = res.headers['x-request-id'];
    return { res, records: log.records.filter((r) => id !== undefined && r.requestId === id) };
  }

  it.each([
    ['a body that is not JSON', '{"clientId":', 400],
    ['a body above the limit', `{"x":"${'x'.repeat(1_048_576)}"}`, 413],
  ])('names and logs a request refused for %s', async (_case, body, status) => {
    const { res, records } = await push(body);
    expect(res.status).toBe(status);
    expect(records).toEqual([
      expect.objectContaining({
        level: 'warn',
        msg: 'request completed',
        req: { id: res.headers['x-request-id'], method: 'POST', path: '/sync/push' },
        res: { statusCode: status },
      }),
    ]);
    // The web application is on another origin: without CORS headers it could not read the id.
    expect(res.headers).toMatchObject({
      'access-control-allow-origin': WEB,
      'access-control-expose-headers': expect.stringContaining('X-Request-Id'),
    });
  });

  it('logs a handled request once, with its user and client', async () => {
    const clientId = randomUUID();
    const { res, records } = await push(JSON.stringify({ clientId, mutations: [] }));
    expect(res.status).toBe(201);
    expect(records).toEqual([
      expect.objectContaining({ level: 'info', msg: 'request completed', clientId, userId: expect.any(String) }),
    ]);
  });

  it('writes the client of a pull, known from its URL when the request starts, once', async () => {
    const tech = await ctx.fixtures.technician(await ctx.fixtures.site());
    const clientId = randomUUID();
    const res = await ctx.api.get(`/sync/pull?cursor=0&clientId=${clientId}`, tech.token);
    expect(res.status).toBe(200);
    // The raw line: JSON.parse keeps one of two equal keys, a strict parser refuses the record.
    const lines = log.lines.filter((line) => line.includes(String(res.headers['x-request-id'])));
    expect(lines.map((line) => line.split('"clientId":').length - 1)).toEqual([1]);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ clientId, userId: tech.id });
  });
});
