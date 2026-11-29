import { HttpStatus } from '@nestjs/common';
import { ProblemException } from './problem';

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
