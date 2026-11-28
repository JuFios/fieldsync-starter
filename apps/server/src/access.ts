import { HttpStatus, Injectable } from '@nestjs/common';
import type { ClientId } from '@fieldsync/sync-core';
import type { AuthUser } from './auth';
import type { Sql } from './db';
import { ProblemException } from './problem';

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
  sites(q: Sql, user: AuthUser): Promise<string[]> {
    return accessibleSites(q, user);
  }
}

/**
 * A client id belongs to the user who used it first (F-33): another user's request under it is
 * refused, so nobody can take the owner's next mutation id or read its last one.
 */
export function clientForbidden(clientId: ClientId): ProblemException {
  return new ProblemException(HttpStatus.FORBIDDEN, 'CLIENT_FORBIDDEN', `Client ${clientId} belongs to another user`);
}
