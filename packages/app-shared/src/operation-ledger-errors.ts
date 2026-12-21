/**
 * Canonical operation-ledger conflict and persistence markers.
 *
 * These strings cross the tRPC wire verbatim and are compared by exact
 * equality by clients (web routers, mobile ledger helpers) and workers to
 * classify retries and decide whether an operation key stays retained. Define
 * each marker once here; every other module imports or re-exports these
 * bindings so a localized edit cannot silently desynchronize classification.
 */

/** The ledger rejected a same-key request while the first is still in flight. */
export const OPERATION_IN_PROGRESS_MESSAGE = 'operation_in_progress';

/** The key was reused for a different intent/resource, so replay is refused. */
export const OPERATION_KEY_REUSE_MISMATCH_MESSAGE = 'operation_key_reuse_mismatch';

/** PR ambiguous transport outcome: a same-key retry reconciles instead of re-executing. */
export const OPERATION_AMBIGUOUS_PR_MESSAGE = "Couldn't confirm — check the PR before retrying.";

/** Security ambiguous transport outcome: a same-key retry reconciles instead of re-submitting. */
export const OPERATION_AMBIGUOUS_SECURITY_MESSAGE =
  "Couldn't confirm — check the security review before retrying.";

/** A settled failed row replayed under the same key: no recovery, fresh key. */
export const OPERATION_REPLAY_FAILED_MESSAGE = 'This action did not complete. Please try again.';

/** Confirmed outcome whose settle failed: a same-key retry re-records it. */
export const OPERATION_SETTLE_FAILED_MESSAGE =
  'The action completed, but we could not record the result. Please try again.';

/** The reconcile-pending write failed, so the same-key retry guarantee does not hold. */
export const OPERATION_PERSISTENCE_FAILED_MESSAGE =
  'We could not record this action. Please try again later.';

/** A settled row whose stored canonical result cannot be replayed. */
export const OPERATION_RESULT_UNREADABLE_MESSAGE =
  'We could not read the recorded result of this action. Please try again.';

/** The router settled a merge row because the PR head moved or the PR closed. */
export const OPERATION_SETTLED_MERGE_CONFLICT_MESSAGE = 'GitHub reported a conflict for this PR';
