import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import type { ConfigService } from '@nestjs/config';
import type { AuthUser } from '../../src/access/auth';
import type { EnvironmentVariables } from '../../src/config/config';
import { ProblemException } from '../../src/common/problem';
import { RateLimit, RateLimitGuard, rateLimitOptions } from '../../src/common/rate-limit';
import { mockConfig } from './support';

/** Routes as the guard sees them: two in the write group, one in the read group, one in no group. */
class Routes {
  @RateLimit('write')
  write(this: void): void {}

  @RateLimit('write')
  alsoWrite(this: void): void {}

  @RateLimit('read')
  read(this: void): void {}

  open(this: void): void {}

  alsoOpen(this: void): void {}
}

type Route = 'write' | 'alsoWrite' | 'read' | 'open' | 'alsoOpen';

const LIMITS = {
  THROTTLE_IP_PER_MINUTE: 2,
  THROTTLE_WRITE_PER_SECOND: 2,
  THROTTLE_WRITE_PER_MINUTE: 100,
  THROTTLE_READ_PER_SECOND: 100,
  THROTTLE_READ_PER_MINUTE: 100,
  THROTTLE_STREAM_PER_MINUTE: 100,
};

function context(route: Route, req: { ip: string; user?: AuthUser }): ExecutionContext {
  const request = { ...req, ips: [], headers: {} };
  return {
    getHandler: () => Routes.prototype[route],
    getClass: () => Routes,
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => ({ header: jest.fn() }) }),
  } as unknown as ExecutionContext;
}

/** The answer of the guard to one request: allowed, or the problem it was refused with. */
async function answer(guard: RateLimitGuard, ctx: ExecutionContext) {
  try {
    return await guard.canActivate(ctx);
  } catch (err) {
    if (!(err instanceof ProblemException)) throw err;
    return { status: err.getStatus(), code: err.code, retryAfter: err.retryAfterSeconds };
  }
}

describe('RateLimitGuard', () => {
  let guard: RateLimitGuard;
  const alice: AuthUser = { id: 'alice', role: 'technician' };
  const bob: AuthUser = { id: 'bob', role: 'technician' };

  beforeEach(async () => {
    const config = mockConfig(LIMITS) as unknown as ConfigService<EnvironmentVariables, true>;
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot(rateLimitOptions(config, new Reflector()))],
      providers: [RateLimitGuard],
    }).compile();
    await moduleRef.init();
    guard = moduleRef.get(RateLimitGuard);
  });

  const refused = { status: 429, code: 'TOO_MANY_REQUESTS', retryAfter: expect.any(Number) as number };

  it("refuses a user's request over the group's burst with a 429 problem and a Retry-After of at least a second", async () => {
    const answers = [];
    for (let i = 0; i < 3; i += 1) answers.push(await answer(guard, context('write', { ip: '10.0.0.1', user: alice })));
    expect(answers).toEqual([true, true, refused]);
    const last = answers[2] as { retryAfter: number };
    expect(last.retryAfter).toBeGreaterThanOrEqual(1);
  });

  it('counts each user on their own, whatever address they share', async () => {
    for (let i = 0; i < 2; i += 1) await answer(guard, context('write', { ip: '10.0.0.1', user: alice }));
    expect(await answer(guard, context('write', { ip: '10.0.0.1', user: bob }))).toBe(true);
  });

  it('counts requests without a user by their address', async () => {
    const anonymous = (ip: string) => answer(guard, context('open', { ip }));
    expect([await anonymous('10.0.0.2'), await anonymous('10.0.0.2'), await anonymous('10.0.0.2')]).toEqual([
      true,
      true,
      refused,
    ]);
    expect(await anonymous('10.0.0.3')).toBe(true);
  });

  it('counts every route of a group against one limit, and each group on its own', async () => {
    const write = (route: 'write' | 'alsoWrite') => answer(guard, context(route, { ip: '10.0.0.5', user: alice }));
    expect([await write('write'), await write('alsoWrite'), await write('alsoWrite'), await write('write')]).toEqual([
      true,
      true,
      refused,
      refused,
    ]);
    expect(await answer(guard, context('read', { ip: '10.0.0.5', user: alice }))).toBe(true);
  });

  it("counts an address's requests on every route against one limit", async () => {
    const anonymous = (route: 'open' | 'alsoOpen') => answer(guard, context(route, { ip: '10.0.0.6' }));
    expect([await anonymous('open'), await anonymous('alsoOpen'), await anonymous('alsoOpen')]).toEqual([
      true,
      true,
      refused,
    ]);
  });

  it('counts a request once against its address, although both registrations of the guard see it without a user', async () => {
    // A public route: the token check in between sets no user, so the second run sees what the first did.
    const twice = async (ip: string) => {
      const ctx = context('open', { ip });
      const before = await answer(guard, ctx);
      return before === true ? answer(guard, ctx) : before;
    };
    expect([await twice('10.0.0.7'), await twice('10.0.0.7'), await twice('10.0.0.7')]).toEqual([true, true, refused]);
  });

  it('does not limit a known user on a route without a group (only the address limit, before sign-in, applies)', async () => {
    const answers = [];
    for (let i = 0; i < 5; i += 1) answers.push(await answer(guard, context('open', { ip: '10.0.0.4', user: alice })));
    expect(answers).toEqual([true, true, true, true, true]);
  });
});
