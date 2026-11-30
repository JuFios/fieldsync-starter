import { describeWithDb, useIntegration } from '../support/integration';
import request from 'supertest';
import type { Server } from 'node:http';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '@fieldsync/sync-core';

const WEB = 'https://app.example.com';

/** Security headers (helmet) and CORS limited to the configured origins. */
describeWithDb('HTTP headers', () => {
  const ctx = useIntegration({ CORS_ORIGINS: WEB, API_DOCS_ENABLED: 'true' });
  const http = () => request(ctx.server.app.getHttpServer() as Server);

  it('sends the security headers of a JSON API on answers and errors', async () => {
    for (const res of [
      await http().get('/health'),
      await http().get('/me').set(PROTOCOL_HEADER, String(PROTOCOL_VERSION)),
    ]) {
      expect(res.headers).toMatchObject({
        'content-security-policy': "default-src 'none';frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'SAMEORIGIN',
        'referrer-policy': 'no-referrer',
        'strict-transport-security': expect.stringContaining('max-age='),
      });
    }
  });

  it("keeps Swagger UI working: it gets helmet's default policy, without upgrade-insecure-requests", async () => {
    const res = await http().get('/docs/');
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toContain("script-src 'self'");
    expect(res.headers['content-security-policy']).not.toContain('upgrade-insecure-requests');
  });

  it('lets the configured origin read answers, with Retry-After and X-Request-Id exposed', async () => {
    const preflight = await http()
      .options('/sync/pull')
      .set('Origin', WEB)
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', `authorization, ${PROTOCOL_HEADER.toLowerCase()}`);
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(WEB);
    const res = await http().get('/health').set('Origin', WEB);
    expect(res.headers['access-control-allow-origin']).toBe(WEB);
    expect(res.headers['access-control-expose-headers']).toBe('Retry-After,X-Request-Id');
    // Every answer names the request, so a user or a support desk can point at its log records.
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('gives any other origin no CORS headers, so a browser does not let its pages read answers', async () => {
    const res = await http().get('/health').set('Origin', 'https://evil.example.net');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    const preflight = await http()
      .options('/sync/pull')
      .set('Origin', 'https://evil.example.net')
      .set('Access-Control-Request-Method', 'GET');
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
  });
});
