/** The client's storage refused a write (full, or unavailable); `cause` is the storage's error. */
export class StorageFailure extends Error {
  constructor(cause: unknown) {
    super(`The client's storage refused a write: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
    this.name = 'StorageFailure';
  }
}

/** A request that got no answer within the client's request timeout. */
export class RequestTimeout extends Error {
  constructor(readonly ms: number) {
    super(`No answer within ${ms} ms`);
    this.name = 'RequestTimeout';
  }
}

/** What a step of a disposed client rejects with: it stops without storing or reporting anything. */
export class ClientDisposed extends Error {
  constructor() {
    super('The sync client was disposed');
    this.name = 'ClientDisposed';
  }
}

/**
 * An answer to a kept rejection (`MutateOptions.resolves`) when the rejection is no longer kept: it
 * was answered or dismissed already, perhaps in another tab. Nothing was queued.
 */
export class RejectionAlreadyResolved extends Error {
  constructor(readonly seq: number) {
    super(`The rejection ${seq} was already answered or dismissed`);
    this.name = 'RejectionAlreadyResolved';
  }
}
