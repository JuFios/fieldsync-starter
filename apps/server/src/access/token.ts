import { createHash } from 'node:crypto';

/**
 * What the database keeps of a token: its SHA-256. A module of its own, importing nothing of the
 * application, so the auth guard and the seed share it without an import cycle. Why a fast, unsalted
 * hash is right for a random token and wrong for a password: see the TokenHashes migration.
 */
export function tokenHash(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}
