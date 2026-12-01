import { HttpStatus, Injectable, SetMetadata, type ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import {
  ThrottlerGuard,
  type ThrottlerLimitDetail,
  type ThrottlerModuleOptions,
  type ThrottlerRequest,
} from '@nestjs/throttler';
import type { AuthedRequest } from '../access/auth';
import type { EnvironmentVariables } from '../config/config';
import { ProblemException } from './problem';

/** Which limits a route counts against (see {@link RateLimit}). */
export type RateGroup = 'write' | 'read' | 'stream';

const RATE_GROUP = 'fieldsync:rate-group';

/** Puts a route (or every route of a controller) into a group of the per-user limits. */
export const RateLimit = (group: RateGroup) => SetMetadata(RATE_GROUP, group);

/** Names of the limits (`@nestjs/throttler` named throttlers). */
const IP = 'ip';
const BURST = 'burst';
const SUSTAINED = 'sustained';

/** The group of a route: its own, or else its controller's. */
function groupOf(reflector: Reflector, context: ExecutionContext): RateGroup | undefined {
  return reflector.getAllAndOverride<RateGroup | undefined>(RATE_GROUP, [context.getHandler(), context.getClass()]);
}

/**
 * Requests the address limit has counted. The guard runs twice (see {@link RateLimitGuard}); on a
 * public route the token check sets no user, so without this the second run would count the request
 * against its address again.
 */
const countedByAddress = new WeakSet<object>();

function requestOf(context: ExecutionContext): object {
  return context.switchToHttp().getRequest<object>();
}

function userOf(context: ExecutionContext): AuthedRequest['user'] | undefined {
  return context.switchToHttp().getRequest<Partial<AuthedRequest>>().user;
}

/**
 * The limits, from the configuration: per IP address before authentication, so that requests
 * without a valid token cannot make the server look tokens up as fast as they arrive (the only
 * check of credentials there is: every request authenticates); per user and route group after it,
 * a short burst and a longer window, so one user's client cannot take the server from the others.
 * Each guard below sees only its own limits (`skipIf`); a route without a group has the IP limit only.
 */
export function rateLimitOptions(
  config: ConfigService<EnvironmentVariables, true>,
  reflector: Reflector,
): ThrottlerModuleOptions {
  const perUser = {
    write: {
      burst: config.get('THROTTLE_WRITE_PER_SECOND', { infer: true }),
      sustained: config.get('THROTTLE_WRITE_PER_MINUTE', { infer: true }),
    },
    read: {
      burst: config.get('THROTTLE_READ_PER_SECOND', { infer: true }),
      sustained: config.get('THROTTLE_READ_PER_MINUTE', { infer: true }),
    },
    stream: { burst: undefined, sustained: config.get('THROTTLE_STREAM_PER_MINUTE', { infer: true }) },
  } satisfies Record<RateGroup, { burst: number | undefined; sustained: number }>;
  const limitOf = (kind: 'burst' | 'sustained') => (context: ExecutionContext) => {
    const group = groupOf(reflector, context);
    return (group === undefined ? undefined : perUser[group][kind]) ?? Number.MAX_SAFE_INTEGER;
  };
  return {
    // The guard answers with a problem and the standard Retry-After itself (see RateLimitGuard): for
    // a named limit the library's header would be `Retry-After-<name>`, which no client reads.
    setHeaders: false,
    throttlers: [
      {
        name: IP,
        ttl: 60_000,
        limit: config.get('THROTTLE_IP_PER_MINUTE', { infer: true }),
        skipIf: (context) => userOf(context) !== undefined || countedByAddress.has(requestOf(context)),
      },
      {
        name: BURST,
        ttl: 1_000,
        limit: limitOf('burst'),
        skipIf: (context) => userOf(context) === undefined || groupOf(reflector, context) === undefined,
      },
      {
        name: SUSTAINED,
        ttl: 60_000,
        limit: limitOf('sustained'),
        skipIf: (context) => userOf(context) === undefined || groupOf(reflector, context) === undefined,
      },
    ],
  };
}

/**
 * `ThrottlerGuard` (NestJS "Rate limiting"), registered twice as a global guard: before the
 * authentication guard, where only the IP limit applies, and after it, where only the user's limits
 * do. Requests are counted per user once the user is known (RFC 6585, section 4, leaves the key to
 * the server: "authentication credentials" are one), per address before: behind a proxy the address
 * is the client's only with TRUST_PROXY set. Limits are kept in this instance's memory, so with N
 * instances behind a balancer a user gets up to N times the limit (README, Limitations).
 */
@Injectable()
export class RateLimitGuard extends ThrottlerGuard {
  protected override getTracker(req: Record<string, unknown>): Promise<string> {
    const user = (req as Partial<AuthedRequest>).user;
    return user === undefined ? super.getTracker(req).then((ip) => `ip:${ip}`) : Promise.resolve(`user:${user.id}`);
  }

  /**
   * One count per limit, tracker and group, shared by every route of the group: the library's key
   * names the controller and the handler, so each route would have a count of its own and a user
   * could make the group's limit once on every route of it (pull, snapshot and /me are three reads).
   * The address limit is one count over every route, as the address is what it limits.
   */
  protected override generateKey(context: ExecutionContext, tracker: string, name: string): string {
    const scope = name === IP ? 'all' : (groupOf(this.reflector, context) ?? 'none');
    return `${name}:${scope}:${tracker}`;
  }

  /** Counts a request, and notes that the address limit has counted it (once per request). */
  protected override handleRequest(props: ThrottlerRequest): Promise<boolean> {
    if (props.throttler.name === IP) countedByAddress.add(requestOf(props.context));
    return super.handleRequest(props);
  }

  protected override throwThrottlingException(_context: ExecutionContext, limit: ThrottlerLimitDetail): Promise<void> {
    throw new ProblemException(
      HttpStatus.TOO_MANY_REQUESTS,
      'TOO_MANY_REQUESTS',
      'Too many requests; retry after the time Retry-After gives',
      undefined,
      Math.max(1, limit.timeToBlockExpire),
    );
  }
}
