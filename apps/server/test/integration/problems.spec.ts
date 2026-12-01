import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '@fieldsync/sync-core';
import request from 'supertest';
import { PullService } from '../../src/sync/pull.service';
import { describeWithDb, useIntegration } from '../support/integration';

/** Every error answer is a problem (RFC 9457) with a code, on every route. */
describeWithDb('error answers', () => {
  const ctx = useIntegration({ JSON_BODY_LIMIT_BYTES: '1048576', DB_LOCK_TIMEOUT_MS: '200' });
  // Every request speaks the current protocol, so only the case under test makes it fail.
  const http = () =>
    request.agent(ctx.server.app.getHttpServer() as Server).set(PROTOCOL_HEADER, String(PROTOCOL_VERSION));

  it('answers a missing token with a 401 problem', async () => {
    const res = await http().get('/sync/pull');
    expect({ status: res.status, type: res.headers['content-type'], body: res.body as unknown }).toEqual({
      status: 401,
      type: expect.stringMatching(/^application\/problem\+json/),
      body: {
        type: 'about:blank',
        title: 'Unauthorized',
        status: 401,
        detail: expect.any(String),
        code: 'UNAUTHORIZED',
      },
    });
  });

  it('answers a database failure that may pass, anywhere in a request, with 503 TRANSIENT and Retry-After', async () => {
    const tech = await ctx.fixtures.technician(await ctx.fixtures.site());
    // The authentication guard reads the users table first: a lock held on it outlasts the server's
    // lock timeout there, before any service runs (the test app's is DB_LOCK_TIMEOUT_MS=200).
    const lock = await ctx.db.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('LOCK TABLE users IN ACCESS EXCLUSIVE MODE');
      const res = await http().get('/me').set('authorization', `Bearer ${tech.token}`);
      expect({
        status: res.status,
        retryAfter: res.headers['retry-after'],
        code: (res.body as { code?: string }).code,
      }).toEqual({
        status: 503,
        retryAfter: '1',
        code: 'TRANSIENT',
      });
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
    expect((await http().get('/me').set('authorization', `Bearer ${tech.token}`)).status).toBe(200);
  });

  it('lists every invalid field of a request', async () => {
    const tech = await ctx.fixtures.technician(await ctx.fixtures.site());
    const res = await http().get('/sync/pull?cursor=abc&limit=0').set('authorization', `Bearer ${tech.token}`);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: 'BAD_REQUEST',
      errors: ['cursor must be an integer from 0 to 9007199254740991', 'limit must be an integer from 1 to 500'],
    });
  });

  it.each([
    ['a body that is not JSON', '{"clientId":', 400, 'BAD_REQUEST'],
    ['a body above the limit', `{"x":"${'x'.repeat(1_048_576)}"}`, 413, 'PAYLOAD_TOO_LARGE'],
  ])('answers %s as a problem', async (_case, body, status, code) => {
    const tech = await ctx.fixtures.technician(await ctx.fixtures.site());
    const res = await http()
      .post('/sync/push')
      .set('authorization', `Bearer ${tech.token}`)
      .set('content-type', 'application/json')
      .send(body);
    expect({ status: res.status, code: (res.body as { code?: string }).code }).toEqual({ status, code });
  });

  it('answers an unexpected error with 500 and tells the client nothing about it', async () => {
    const tech = await ctx.fixtures.technician(await ctx.fixtures.site());
    const failure = new TypeError(`secret ${randomUUID()}`);
    const pull = jest.spyOn(ctx.server.app.get(PullService), 'pull').mockRejectedValueOnce(failure);
    try {
      const res = await http().get('/sync/pull').set('authorization', `Bearer ${tech.token}`);
      expect({ status: res.status, body: res.body as unknown }).toEqual({
        status: 500,
        body: {
          type: 'about:blank',
          title: 'Internal Server Error',
          status: 500,
          detail: 'The server could not handle the request',
          code: 'INTERNAL',
        },
      });
      expect(res.text).not.toContain('secret');
    } finally {
      pull.mockRestore();
    }
  });
});
