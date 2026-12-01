import { siteOfRow } from './replication';
import type { StoredRejection } from './storage';
import { WITHHELD_REJECTION_MESSAGE, type EntityName, type Mutation, type Rejection, type Row } from './types';

/**
 * A mutation the server refused, with its reason; the client keeps it for the user to see and act on.
 * `seq` is its place among the kept rejections: unique and never reused (mutation ids start again
 * from 1 under a new client id), so it keys it in a list and names it to `dismissRejection` and to
 * `mutate`'s `resolves`.
 */
export interface RejectedMutation extends Rejection {
  seq: number;
  mutation: Mutation;
}

const ENTITIES: readonly EntityName[] = ['ticket', 'part'];

/**
 * Whether a rejection concerns one of the `lost` sites: an argument names one, or names a row of
 * `base` in one (a part's adjustment names the part only, a moved ticket's arguments an old site).
 */
function concernsSites(
  r: Pick<RejectedMutation, 'mutation'>,
  base: ReadonlyMap<string, Row>,
  lost: ReadonlySet<string>,
) {
  return Object.values(r.mutation.args).some((value) => {
    if (typeof value !== 'string') return false;
    if (lost.has(value)) return true;
    return ENTITIES.some((entity) => {
      const row = base.get(`${entity}/${value}`);
      const site = row === undefined ? undefined : siteOfRow(row);
      return site !== undefined && lost.has(site);
    });
  });
}

/** A rejection with the server's reason withheld: see {@link WITHHELD_REJECTION_MESSAGE}. */
function withheld<R extends RejectedMutation>({ details: _details, ...r }: R): Omit<R, 'details'> {
  return { ...r, message: WITHHELD_REJECTION_MESSAGE };
}

function isWithheld(r: RejectedMutation): boolean {
  return r.message === WITHHELD_REJECTION_MESSAGE && r.details === undefined;
}

/** Whether a rejection's reason has to give way once the `lost` sites are gone (task 3.3.4). */
function toWithhold(r: RejectedMutation, base: ReadonlyMap<string, Row>, lost: ReadonlySet<string>): boolean {
  return !isWithheld(r) && concernsSites(r, base, lost);
}

/**
 * The rejections the client keeps in memory, as stored (other tabs add to and dismiss from the
 * stored list, which is the one to trust). The server's message and details of a rejection may show
 * rows of the sites the mutator saw: once the user loses access to one of them they give way to
 * {@link WITHHELD_REJECTION_MESSAGE}; the code, the outcome of the user's own mutation, stays.
 */
export class RejectionBook {
  private kept: readonly RejectedMutation[] = [];

  get all(): readonly RejectedMutation[] {
    return this.kept;
  }

  replace(rejections: readonly RejectedMutation[]): void {
    this.kept = rejections;
  }

  remove(seq: number): void {
    this.kept = this.kept.filter((r) => r.seq !== seq);
  }

  clear(): void {
    this.kept = [];
  }

  /**
   * The stored rejections that lose their reason with the `lost` sites, as they are to be written.
   * Asked before the rows of those sites are dropped from `base`, which tells which rows were in them.
   */
  static withholding(
    stored: readonly StoredRejection[],
    base: ReadonlyMap<string, Row>,
    lost: ReadonlySet<string>,
  ): StoredRejection[] {
    return stored.filter((r) => toWithhold(r, base, lost)).map(withheld);
  }

  /** The same for the rejections in memory, once the stored ones are written. */
  withhold(base: ReadonlyMap<string, Row>, lost: ReadonlySet<string>): void {
    if (lost.size === 0) return;
    this.kept = this.kept.map((r) => (toWithhold(r, base, lost) ? withheld(r) : r));
  }
}
