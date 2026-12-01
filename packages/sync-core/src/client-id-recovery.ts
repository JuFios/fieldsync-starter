import { ClientDisposed, StorageFailure } from './errors';
import type { StoredMutation, SyncStorage } from './storage';
import type { RequestOptions, Transport } from './transport';
import type { ClientId, LastMutationId, PushResponse } from './types';

/** What the recovery needs of the client it runs for. */
export interface RecoveryPort {
  readonly transport: Pick<Transport, 'push' | 'retire'>;
  readonly storage: Pick<SyncStorage, 'restartClient' | 'load'>;
  /** Runs one request with the client's signal and timeout. */
  request<T>(send: (init: RequestOptions) => Promise<T>): Promise<T>;
  newClientId(): ClientId;
  /** The queued mutations the server has not answered yet, in order. */
  unsent(): StoredMutation[];
  /** The head of `candidates` that fits in one push. */
  nextBatch(candidates: readonly StoredMutation[]): StoredMutation[];
  /**
   * Stores the answer to copies sent under a retired id; a copy the answer does not mention is
   * taken as applied and waits for a pull.
   */
  acknowledgeCopies(batch: readonly StoredMutation[], answer: PushResponse): Promise<void>;
  /** Whether the client stopped syncing (an update is required, or it was disposed). */
  stopped(): boolean;
}

/** The client id the client continues under, and its queue renumbered from 1. */
export interface Restarted {
  id: ClientId;
  pending: StoredMutation[];
}

/**
 * Gives up a client id after a 409 `MUTATION_OUT_OF_ORDER` (the server misses mutations the client no
 * longer has) or a retired id. Renumbering the queue under the same id could let a late copy of an
 * old request apply one twice, so the id is retired on the server (nothing new is applied under it
 * from then on), then the client learns what became of the mutations the server handled under it,
 * and continues under a new id. The caller stores the intent first, so a restart finishes this.
 */
export async function retireClientId(port: RecoveryPort, old: ClientId): Promise<Restarted | undefined> {
  const retire = port.transport.retire?.bind(port.transport);
  if (!retire) return undefined;
  const { lastMutationId } = await port.request((init) => retire(old, init));
  if (port.stopped()) throw new ClientDisposed();
  await collectOutcomes(port, old, lastMutationId);
  return restart(port, lastMutationId);
}

/**
 * The server refused this client id: another user owns it (403 `CLIENT_FORBIDDEN`). Nothing of this
 * client was ever applied under it (the refusal comes before anything is applied), so the client
 * continues under a new id with its whole queue renumbered from 1; it cannot retire an id it does
 * not own, and needs not to.
 */
export async function replaceClientId(port: RecoveryPort): Promise<Restarted> {
  const restarted = await restart(port, 0);
  if (port.stopped()) throw new ClientDisposed();
  return restarted;
}

/**
 * The mutations of the queue the server handled under the retired id `old`, up to `handled`, whose
 * answer the client never got (it was lost, or the push carrying it ended in the 409). Sent again
 * under the old id, they are answered with the stored outcome, since the server answers copies of
 * handled mutations even under a retired id; so a rejection reaches the user instead of vanishing.
 * Nothing is applied again.
 */
async function collectOutcomes(port: RecoveryPort, old: ClientId, handled: LastMutationId): Promise<void> {
  for (;;) {
    const unknown = port.unsent().filter((q) => q.mutation.id <= handled);
    if (unknown.length === 0) return;
    const batch = port.nextBatch(unknown);
    if (batch.length === 0) return;
    const answer = await port.request((init) =>
      port.transport.push({ clientId: old, mutations: batch.map((q) => q.mutation) }, init),
    );
    await port.acknowledgeCopies(batch, answer);
  }
}

/** Continues under a new id, the queue after `handled` renumbered from 1, as stored. */
async function restart(port: RecoveryPort, handled: LastMutationId): Promise<Restarted> {
  const id = port.newClientId();
  try {
    await port.storage.restartClient(id, handled);
    const state = await port.storage.load();
    return { id, pending: state.pending };
  } catch (err) {
    throw new StorageFailure(err);
  }
}
