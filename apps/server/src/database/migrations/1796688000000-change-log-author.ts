import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `change_log.client_id`: the client whose mutation wrote the change. The delay from a write to its
 * delivery (task 3.3.8) is about the other clients, so a pull by the writing client does not count
 * (see `PullService`). Never sent to clients: another user's client id is theirs alone. NULL for
 * changes written before. No foreign key: the column only feeds a metric, and a key check per change
 * would sit on the path every write takes. A nullable column without a default changes only the
 * catalog.
 */
export class ChangeLogAuthor1796688000000 implements MigrationInterface {
  name = 'ChangeLogAuthor1796688000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE change_log ADD COLUMN client_id uuid`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE change_log DROP COLUMN client_id`);
  }
}
