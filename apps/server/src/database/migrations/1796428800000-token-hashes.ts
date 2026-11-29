import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Users' tokens are kept as SHA-256 hashes (`token_hash`), not as the tokens themselves: someone who
 * reads the database (a backup, a replica, a leaked dump) can no longer sign in as any user. A fast
 * hash is enough for a token, unlike for a password: a token is a random value of at least 128 bits,
 * which no number of guesses can find, so slowing guesses down adds nothing; and an unsalted hash can
 * be looked up through a unique index on every request. Existing tokens keep working: their hashes
 * are computed here (`sha256()` is built into PostgreSQL), in the same transaction that drops them.
 *
 * Reverting cannot bring the tokens back. `down()` restores the column with a value no client can
 * know, so after a revert every user needs a new token.
 */
export class TokenHashes1796428800000 implements MigrationInterface {
  name = 'TokenHashes1796428800000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE users ADD COLUMN token_hash bytea`);
    await q.query(`UPDATE users SET token_hash = sha256(convert_to(token, 'UTF8'))`);
    await q.query(`ALTER TABLE users ALTER COLUMN token_hash SET NOT NULL`);
    await q.query(`ALTER TABLE users ADD CONSTRAINT users_token_hash_key UNIQUE (token_hash)`);
    await q.query(`ALTER TABLE users DROP COLUMN token`);
  }

  async down(q: QueryRunner): Promise<void> {
    // A random value per user (gen_random_uuid() is built in since PostgreSQL 13): unique, and no
    // client holds it.
    await q.query(`ALTER TABLE users ADD COLUMN token text`);
    await q.query(`UPDATE users SET token = 'revoked:' || gen_random_uuid()`);
    await q.query(`ALTER TABLE users ALTER COLUMN token SET NOT NULL`);
    await q.query(`ALTER TABLE users ADD CONSTRAINT users_token_key UNIQUE (token)`);
    await q.query(`ALTER TABLE users DROP COLUMN token_hash`);
  }
}
