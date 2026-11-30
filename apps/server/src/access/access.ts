import { HttpStatus, Injectable } from '@nestjs/common';
import type { ClientId, Profile } from '@fieldsync/sync-core';
import type { AuthUser } from './auth';
import { Db, type Sql } from '../database/db';
import { ProblemException } from '../common/problem';

/**
 * Site ids the user may read and write, read through `q`. Admins can access every site; anyone else
 * exactly the sites assigned to them, so a user without assignments gets none (deny by default).
 */
export async function accessibleSites(q: Sql, user: AuthUser): Promise<string[]> {
  if (user.role === 'admin') {
    const { rows } = await q.query<{ id: string }>(`SELECT id FROM sites ORDER BY id`);
    return rows.map((r) => r.id);
  }
  const { rows } = await q.query<{ site_id: string }>(
    `SELECT site_id FROM user_sites WHERE user_id = $1 ORDER BY site_id`,
    [user.id],
  );
  return rows.map((r) => r.site_id);
}

/**
 * The one place that decides which sites a user can access. Every path that reads or writes site
 * data asks it: pull, snapshot, stream, `/me` and push. The caller passes its own connection or
 * transaction, so the answer comes from the same database snapshot as the data it filters, and an
 * access change lands either before or after a request, never in the middle of it.
 */
@Injectable()
export class AccessService {
  constructor(private readonly db: Db) {}

  sites(q: Sql, user: AuthUser): Promise<string[]> {
    return accessibleSites(q, user);
  }

  /**
   * Who the user is and the sites they can access with their names, ordered by name (`GET /me`):
   * read in one read-only transaction, so the names belong to the sites of one moment.
   */
  profile(user: AuthUser): Promise<Profile> {
    return this.db.tx(
      async (c) => {
        const ids = await accessibleSites(c, user);
        const { rows } = await c.query<{ id: string; name: string }>(
          `SELECT id, name FROM sites WHERE id = ANY($1) ORDER BY name`,
          [ids],
        );
        return { id: user.id, role: user.role, sites: rows };
      },
      { isolation: 'REPEATABLE READ', readOnly: true },
    );
  }

  /**
   * The sites of a user whose token is checked again, for a connection that outlives the request
   * that opened it (the event stream): null once the token no longer signs this user in (revoked or
   * replaced); the role is read again too, so an admin who became a technician loses the other sites.
   */
  async sitesIfStillSignedIn(q: Sql, user: AuthUser, tokenHash: Buffer): Promise<string[] | null> {
    const { rows } = await q.query<AuthUser>(`SELECT id, role FROM users WHERE token_hash = $1`, [tokenHash]);
    const current = rows[0];
    if (current?.id !== user.id) return null;
    return accessibleSites(q, current);
  }
}

/**
 * A client id belongs to the user who used it first (F-33): another user's request under it is
 * refused, so nobody can take the owner's next mutation id or read its last one.
 */
export function clientForbidden(clientId: ClientId): ProblemException {
  return new ProblemException(HttpStatus.FORBIDDEN, 'CLIENT_FORBIDDEN', `Client ${clientId} belongs to another user`);
}
