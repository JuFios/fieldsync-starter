import { get } from 'node:http';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '@fieldsync/sync-core';
import { describeWithDb, useIntegration } from '../support/integration';
import { listenOnLoopback } from '../support/stream';

/** The status of `GET path` over a real connection, without reading the (possibly endless) body. */
function statusOf(port: number, path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = get(
      { host: '127.0.0.1', port, path, headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION), ...headers } },
      (res) => {
        resolve(res.statusCode ?? 0);
        req.destroy();
      },
    );
    req.on('error', reject);
  });
}

/**
 * A token is a secret: in a URL it ends up in browser history, proxy and server access logs and
 * Referer headers (OWASP REST Security Cheat Sheet, "Sensitive information in HTTP requests"). The
 * original server took it from `?token=` on the stream, a second way to authenticate the same user (F-41).
 */
describeWithDb('a token in the URL', () => {
  const ctx = useIntegration();

  it('does not open the event stream', async () => {
    const site = await ctx.fixtures.site();
    const tech = await ctx.fixtures.technician(site);
    const port = await listenOnLoopback(ctx.server.app);
    expect(await statusOf(port, `/sync/stream?token=${encodeURIComponent(tech.token)}`)).toBe(401);
  });

  it('is not needed: the stream opens with the bearer header', async () => {
    const site = await ctx.fixtures.site();
    const tech = await ctx.fixtures.technician(site);
    const port = await listenOnLoopback(ctx.server.app);
    expect(await statusOf(port, '/sync/stream', { authorization: `Bearer ${tech.token}` })).toBe(200);
  });
});
