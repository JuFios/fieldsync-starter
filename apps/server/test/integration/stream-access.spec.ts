import { get } from 'node:http';
import { randomUUID } from 'node:crypto';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '@fieldsync/sync-core';
import type { TestUser } from '../support/fixtures';
import { describeWithDb, useIntegration } from '../support/integration';
import { eventually, listenOnLoopback, openStream } from '../support/stream';

const HEARTBEAT_MS = 1_000;

/** Access of an open event stream over real HTTP: it is checked again at every heartbeat (H-10). */
describeWithDb('access of an open event stream', () => {
  const ctx = useIntegration({ STREAM_HEARTBEAT_MS: String(HEARTBEAT_MS), STREAMS_PER_USER: '2' });

  const create = (user: TestUser, siteId: string) =>
    ctx.api.post(
      '/sync/push',
      {
        clientId: randomUUID(),
        mutations: [{ id: 1, name: 'ticket.create', args: { id: randomUUID(), siteId, title: 'T', description: '' } }],
      },
      user.token,
    );
  const pokes = (text: string) => text.split('\n').filter((line) => line === 'event: poke').length;

  async function open(user: TestUser) {
    const port = await listenOnLoopback(ctx.server.app);
    const stream = await openStream(port, { authorization: `Bearer ${user.token}` });
    expect(await eventually(() => stream.text().includes('event: ready'), 3_000)).toBe(true);
    return stream;
  }

  it('ends once the token no longer signs the user in', async () => {
    const tech = await ctx.fixtures.technician(await ctx.fixtures.site());
    const stream = await open(tech);
    let ended = false;
    void stream.ended.then(() => (ended = true));
    await ctx.db.query(`UPDATE users SET token_hash = sha256(gen_random_uuid()::text::bytea) WHERE id = $1`, [tech.id]);
    expect(await eventually(() => ended, 3 * HEARTBEAT_MS)).toBe(true);
    stream.close();
  });

  it('pokes when access changes, and stops poking for a revoked site', async () => {
    const north = await ctx.fixtures.site('North');
    const south = await ctx.fixtures.site('South');
    const tech = await ctx.fixtures.technician(north, south);
    const admin = await ctx.fixtures.admin();
    const stream = await open(tech);
    try {
      await ctx.db.query(`DELETE FROM user_sites WHERE user_id = $1 AND site_id = $2`, [tech.id, south]);
      // The change of access itself is a poke: the client pulls and drops South's rows.
      expect(await eventually(() => pokes(stream.text()) === 1, 3 * HEARTBEAT_MS)).toBe(true);
      await create(admin, south);
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(pokes(stream.text())).toBe(1);
      await create(admin, north);
      expect(await eventually(() => pokes(stream.text()) === 2, 2_000)).toBe(true);
    } finally {
      stream.close();
    }
  });

  it('refuses a stream beyond STREAMS_PER_USER with 429 and Retry-After, and takes one again once a stream ends', async () => {
    const tech = await ctx.fixtures.technician(await ctx.fixtures.site());
    const port = await listenOnLoopback(ctx.server.app);
    const first = await open(tech);
    const second = await open(tech);
    const refused = await new Promise<{ status: number; retryAfter: string | undefined }>((resolve, reject) => {
      const req = get(
        {
          host: '127.0.0.1',
          port,
          path: '/sync/stream',
          headers: { authorization: `Bearer ${tech.token}`, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
        },
        (res) => {
          resolve({ status: res.statusCode ?? 0, retryAfter: res.headers['retry-after'] });
          res.resume();
        },
      );
      req.on('error', reject);
    });
    expect(refused).toEqual({ status: 429, retryAfter: '1' });
    first.close();
    await first.ended;
    const third = await open(tech);
    second.close();
    third.close();
  });
});
