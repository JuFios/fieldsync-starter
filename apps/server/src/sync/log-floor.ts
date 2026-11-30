import { HttpStatus } from '@nestjs/common';
import { onlyRow, type Sql } from '../database/db';
import { ProblemException } from '../common/problem';

/** The two ends of the change log: the highest version given out, and the highest one collected. */
export interface LogEnds {
  head: number;
  floor: number;
}

/** Why a position cannot be served from the log, as the resets metric labels it. */
export type ResetReason = 'below_floor' | 'ahead_of_head';

/** Reads both ends of the log in one statement, so a REPEATABLE READ caller sees them in its snapshot. */
export async function readLogEnds(q: Sql): Promise<LogEnds> {
  const ends = onlyRow(
    await q.query<{ head: string; floor: string }>(
      `SELECT h.version AS head, f.version AS floor FROM log_head h, log_floor f WHERE h.id = 1 AND f.id = 1`,
    ),
    'the head and floor of the log',
  );
  return { head: Number(ends.head), floor: Number(ends.floor) };
}

/**
 * Throws the 410 for a cursor or snapshot watermark the log cannot serve (see {@link resetRequired}
 * and {@link aheadOfLog}), after telling `onReset` why.
 */
export function assertServable(
  position: number,
  { head, floor }: LogEnds,
  onReset: (reason: ResetReason) => void,
): void {
  if (position < floor) {
    onReset('below_floor');
    throw resetRequired(floor);
  }
  if (position > head) {
    onReset('ahead_of_head');
    throw aheadOfLog(floor, head);
  }
}

/**
 * The 410 answer for a cursor or snapshot watermark below the floor of the change log: the changes
 * after it are partly collected, so the client must reload its state from a snapshot. Not
 * retryable as it is (RFC 9110, section 15.5.11: the history after the cursor is gone for good).
 */
export function resetRequired(floor: number): ProblemException {
  return new ProblemException(
    HttpStatus.GONE,
    'RESET_REQUIRED',
    'The changes after this cursor are no longer kept; reload the state from a snapshot',
    { floor },
  );
}

/**
 * The 410 answer for a cursor or snapshot watermark ahead of the head of the change log. The server
 * only hands out versions up to its head, so such a cursor means the database went back to an older
 * state (restored from a backup, failed over to a replica that lagged): the versions after its head
 * will be given to new changes, which a client holding this cursor would take for ones it has and
 * skip for good. The client reloads its state from a snapshot, as for a collected cursor.
 */
export function aheadOfLog(floor: number, head: number): ProblemException {
  return new ProblemException(
    HttpStatus.GONE,
    'RESET_REQUIRED',
    'The cursor is ahead of the change log: the server went back to an older state; reload the state from a snapshot',
    { floor, head },
  );
}
