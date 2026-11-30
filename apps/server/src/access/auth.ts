import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { Db } from '../database/db';
import { IS_PUBLIC_KEY } from '../common/public.decorator';
import { tokenHash } from './token';

export interface AuthUser {
  id: string;
  role: 'admin' | 'technician';
}

/** A request the guard authenticated: its user, and the hash of its token (to check it again later). */
export type AuthedRequest = Request & { user: AuthUser; tokenHash: Buffer };

/** Who sent a request: its user as authenticated, and the hash of its token, to check both again later. */
export type SignedIn = Pick<AuthedRequest, 'user' | 'tokenHash'>;

/**
 * Authenticates every request by its bearer token and attaches the user. Registered globally
 * (`APP_GUARD`); routes marked {@link Public} skip it.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly db: Db,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (isPublic) return true;
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const header = req.headers.authorization;
    // Only the Authorization header: a token in the URL (the original stream took `?token=`, F-41)
    // ends up in browser history, access logs and Referer headers.
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (!token) throw new UnauthorizedException();
    const hash = tokenHash(token);
    const { rows } = await this.db.query<AuthUser>(`SELECT id, role FROM users WHERE token_hash = $1`, [hash]);
    const [user] = rows;
    if (!user) throw new UnauthorizedException();
    req.user = user;
    req.tokenHash = hash;
    return true;
  }
}
