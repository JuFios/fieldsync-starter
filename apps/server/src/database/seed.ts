import { tokenHash } from '../access/token';
import type { Sql } from './db';

export const DEMO = {
  siteA: '00000000-0000-4000-8000-0000000000a1',
  siteB: '00000000-0000-4000-8000-0000000000b1',
  admin: '00000000-0000-4000-8000-000000000001',
  techA: '00000000-0000-4000-8000-000000000002',
  techB: '00000000-0000-4000-8000-000000000003',
};

export async function seedDemo(sql: Sql): Promise<void> {
  await sql.query(
    `INSERT INTO sites (id, name) VALUES ($1, 'North Plant'), ($2, 'South Plant') ON CONFLICT DO NOTHING`,
    [DEMO.siteA, DEMO.siteB],
  );
  await sql.query(
    `INSERT INTO users (id, name, role, token_hash) VALUES
       ($1, 'Alice (admin)', 'admin', $4),
       ($2, 'Tom (North Plant)', 'technician', $5),
       ($3, 'Sara (South Plant)', 'technician', $6)
     ON CONFLICT DO NOTHING`,
    [DEMO.admin, DEMO.techA, DEMO.techB, ...['admin-token', 'tech-a-token', 'tech-b-token'].map(tokenHash)],
  );
  await sql.query(`INSERT INTO user_sites (user_id, site_id) VALUES ($1, $2), ($3, $4) ON CONFLICT DO NOTHING`, [
    DEMO.techA,
    DEMO.siteA,
    DEMO.techB,
    DEMO.siteB,
  ]);
}
