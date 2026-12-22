/**
 * Stable, intent-agnostic operation-ledger markers that cross the wire
 * verbatim. Server producers and client exact-match classifiers (retryability,
 * disabled controls, operation-key rotation) import these bindings so a
 * reworded sentence cannot silently drift between the two sides.
 *
 * The marker text is part of the wire contract: never change a value without
 * updating the classifiers in the same change.
 */

/** The ledger rejected a same-key request while the first one is still in flight. */
export const OPERATION_IN_PROGRESS_MESSAGE = 'operation_in_progress';

/** A settled `failed` row replayed under the same key: no recovery, fresh key. */
export const OPERATION_REPLAY_FAILED_MESSAGE = 'This action did not complete. Please try again.';

/** The effect committed but the settle failed: a same-key retry re-records it. */
export const OPERATION_LEDGER_SETTLE_FAILED_MESSAGE =
  'The action completed, but we could not record the result. Please try again.';

/**
 * The ambiguous outcome could not be recorded as reconcile-pending, so the
 * same-key retry guarantee does not hold; the next submit needs a fresh key.
 */
export const OPERATION_LEDGER_PERSISTENCE_FAILED_MESSAGE =
  'We could not record this action. Please try again later.';

/**
 * A settled row whose stored canonical result does not match its intent's
 * result shape cannot be replayed, so it is surfaced as unreadable.
 */
export const OPERATION_LEDGER_RESULT_UNREADABLE_MESSAGE =
  'We could not read the recorded result of this action. Please try again.';
