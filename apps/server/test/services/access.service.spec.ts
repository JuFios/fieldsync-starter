import { Test } from '@nestjs/testing';
import { AccessService } from '../../src/access/access';
import type { AuthUser } from '../../src/access/auth';
import { Db, type Sql } from '../../src/database/db';
import { tokenHash } from '../../src/access/token';
import { mockDb, result, type MockDb } from './support';

const NORTH = '00000000-0000-4000-8000-0000000000a1';
const SOUTH = '00000000-0000-4000-8000-0000000000b1';
const TECH: AuthUser = { id: 'tech-1', role: 'technician' };
const ADMIN: AuthUser = { id: 'admin-1', role: 'admin' };

/** The users, sites and assignments as the access queries see them. */
class Tables {
  users = new Map<string, AuthUser & { hash: Buffer }>();
  sites = [NORTH, SOUTH];
  assigned = new Map<string, string[]>();
  names: Record<string, string> = { [NORTH]: 'North', [SOUTH]: 'South' };

  answer(sql: string, params: unknown[] = []) {
    if (sql.includes('FROM users')) {
      const hash = params[0] as Buffer;
      const user = [...this.users.values()].find((u) => u.hash.equals(hash));
      return result(user ? [{ id: user.id, role: user.role }] : []);
    }
    if (sql.includes('FROM sites WHERE id = ANY')) {
      const wanted = params[0] as string[];
      return result(this.sites.filter((id) => wanted.includes(id)).map((id) => ({ id, name: this.names[id] })));
    }
    if (sql.includes('FROM sites')) return result(this.sites.map((id) => ({ id })));
    if (sql.includes('FROM user_sites')) {
      return result((this.assigned.get(params[0] as string) ?? []).map((site_id) => ({ site_id })));
    }
    throw new Error(`unexpected query: ${sql}`);
  }
}

/** A `Db` double as the connection the service reads through. */
const asSql = (db: MockDb) => db as unknown as Sql;

describe('AccessService', () => {
  let access: AccessService;
  let db: MockDb;
  let tables: Tables;

  beforeEach(async () => {
    tables = new Tables();
    db = mockDb();
    db.query.mockImplementation((sql, params) => Promise.resolve(tables.answer(sql, params)));
    db.inTx.query.mockImplementation((sql, params) => Promise.resolve(tables.answer(sql, params)));
    const moduleRef = await Test.createTestingModule({
      providers: [AccessService, { provide: Db, useValue: db }],
    }).compile();
    access = moduleRef.get(AccessService);
  });

  describe('sites', () => {
    it('gives an admin every site', async () => {
      await expect(access.sites(asSql(db), ADMIN)).resolves.toEqual([NORTH, SOUTH]);
    });

    it('gives a technician exactly the assigned sites', async () => {
      tables.assigned.set(TECH.id, [SOUTH]);
      await expect(access.sites(asSql(db), TECH)).resolves.toEqual([SOUTH]);
    });

    it('gives a technician without assignments no site (deny by default)', async () => {
      await expect(access.sites(asSql(db), TECH)).resolves.toEqual([]);
    });

    it('reads through the connection it is given, so the answer comes from the caller’s snapshot', async () => {
      const other = mockDb();
      other.query.mockResolvedValue(result([{ site_id: NORTH }]));
      await expect(access.sites(asSql(other), TECH)).resolves.toEqual([NORTH]);
      expect(db.query).not.toHaveBeenCalled();
    });
  });

  describe('sitesIfStillSignedIn', () => {
    const hash = tokenHash('token-1');

    it('gives the current sites while the token still signs the user in', async () => {
      tables.users.set(TECH.id, { ...TECH, hash });
      tables.assigned.set(TECH.id, [NORTH]);
      await expect(access.sitesIfStillSignedIn(asSql(db), TECH, hash)).resolves.toEqual([NORTH]);
      tables.assigned.set(TECH.id, []);
      await expect(access.sitesIfStillSignedIn(asSql(db), TECH, hash)).resolves.toEqual([]);
    });

    it('gives null once the token was replaced or revoked', async () => {
      tables.users.set(TECH.id, { ...TECH, hash: tokenHash('token-2') });
      await expect(access.sitesIfStillSignedIn(asSql(db), TECH, hash)).resolves.toBeNull();
    });

    it('gives null when the token now signs in another user', async () => {
      tables.users.set('tech-2', { id: 'tech-2', role: 'technician', hash });
      await expect(access.sitesIfStillSignedIn(asSql(db), TECH, hash)).resolves.toBeNull();
    });

    it('reads the role again: an admin who became a technician keeps only the assigned sites', async () => {
      tables.users.set(ADMIN.id, { id: ADMIN.id, role: 'technician', hash });
      tables.assigned.set(ADMIN.id, [SOUTH]);
      await expect(access.sitesIfStillSignedIn(asSql(db), ADMIN, hash)).resolves.toEqual([SOUTH]);
    });
  });

  describe('profile', () => {
    it('names the user, the role and the accessible sites, in one read-only snapshot', async () => {
      tables.assigned.set(TECH.id, [SOUTH]);
      await expect(access.profile(TECH)).resolves.toEqual({
        id: TECH.id,
        role: 'technician',
        sites: [{ id: SOUTH, name: 'South' }],
      });
      expect(db.tx).toHaveBeenCalledWith(expect.any(Function), { isolation: 'REPEATABLE READ', readOnly: true });
      expect(db.query).not.toHaveBeenCalled();
    });

    it('gives an admin every site with its name', async () => {
      await expect(access.profile(ADMIN)).resolves.toMatchObject({
        sites: [
          { id: NORTH, name: 'North' },
          { id: SOUTH, name: 'South' },
        ],
      });
    });
  });
});
