/**
 * Stable operation-ledger sentences that cross the tRPC wire verbatim from
 * server routes to clients. The mobile ledgers classify failures and retain or
 * rotate operation keys by exact string match, so both the emitters and the
 * classifiers import these constants from the canonical module instead of
 * redeclaring the literals.
 */

/** A settled `failed` row replayed under the same key: terminal, fresh key. */
export const OPERATION_REPLAY_FAILED_MESSAGE = 'This action did not complete. Please try again.';

/**
 * The canonical effect committed but the settle failed: retryable, and a
 * same-key retry reconciles and settles instead of re-executing.
 */
export const OPERATION_LEDGER_SETTLE_FAILED_MESSAGE =
  'The action completed, but we could not record the result. Please try again.';

/**
 * The `reconcile_pending` write failed, so the ambiguous marker's same-key
 * reconcile guarantee does not hold: terminal, fresh key.
 */
export const OPERATION_LEDGER_PERSISTENCE_FAILED_MESSAGE =
  'We could not record this action. Please try again later.';

/**
 * A settled row whose stored canonical result does not match the intent's
 * result shape cannot be replayed, so it is surfaced as unreadable.
 */
export const OPERATION_LEDGER_RESULT_UNREADABLE_MESSAGE =
  'We could not read the recorded result of this action. Please try again.';

/** Ambiguous PR outcome: retryable with the same key so the server reconciles. */
export const PR_OPERATION_AMBIGUOUS_MESSAGE = "Couldn't confirm — check the PR before retrying.";

/** Ambiguous security-review outcome: retryable with the same key. */
export const SECURITY_OPERATION_AMBIGUOUS_MESSAGE =
  "Couldn't confirm — check the security review before retrying.";

/** The GitHub router's message for a merge row it has already settled. */
export const PR_SETTLED_MERGE_CONFLICT_MESSAGE = 'GitHub reported a conflict for this PR';
