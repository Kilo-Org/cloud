// Canonical operation-ledger wire markers and outcome sentences shared by the
// web routers/handlers and mobile ledger helpers. Clients classify by exact
// string match, so these literals must have one source.

/**
 * The ledger rejected a same-key request while the first one is still in flight.
 * Keeps the existing mobile pending/retry UI. Re-exported from the session
 * contract so both packages share one literal.
 */
export { OPERATION_IN_PROGRESS_MESSAGE } from '@kilocode/session-ingest-contracts';
/**
 * The ledger refused a key reused for a different intent/resource/request
 * without any effect or replay. Re-exported from the session contract so both
 * packages share one literal.
 */
export { OPERATION_KEY_REUSE_MISMATCH_MESSAGE } from '@kilocode/session-ingest-contracts';

/** A settled `failed` row replayed under the same key: no recovery, fresh key. */
export const OPERATION_REPLAY_FAILED_MESSAGE = 'This action did not complete. Please try again.';
/**
 * The effect committed but the settle failed: the row is still non-terminal,
 * so a success receipt would falsely claim a retry-safe replay. Surface a
 * retryable server error; a same-key retry reconciles and settles.
 */
export const OPERATION_SETTLE_FAILED_MESSAGE =
  'The action completed, but we could not record the result. Please try again.';
/**
 * The `reconcile_pending` write failed, so the ambiguous marker's promise does
 * not hold. Callers return a distinct non-retryable error so the client must
 * rotate the key instead of blind-retrying.
 */
export const OPERATION_PERSISTENCE_FAILED_MESSAGE =
  'We could not record this action. Please try again later.';
/**
 * A settled row whose stored canonical result does not match its intent's
 * result shape cannot be replayed. Reporting a partial object as a success
 * would claim fields the provider never confirmed, so callers surface it as an
 * unreadable result instead.
 */
export const OPERATION_RESULT_UNREADABLE_MESSAGE =
  'We could not read the recorded result of this action. Please try again.';

/** The GitHub settled-merge conflict message surfaced as a CONFLICT. */
export const PR_CONFLICT_MESSAGE = 'GitHub reported a conflict for this PR';
/** Ambiguous GitHub write outcome; the retry reconciles instead of re-executing. */
export const PR_AMBIGUOUS_MESSAGE = "Couldn't confirm — check the PR before retrying.";
/** Ambiguous security-write outcome; the retry reconciles instead of re-executing. */
export const SECURITY_AMBIGUOUS_MESSAGE =
  "Couldn't confirm — check the security review before retrying.";

/** Ambiguous provider write outcome, naming the provider's PR/MR term. */
export function operationAmbiguousMessage(term: string): string {
  return `Couldn't confirm — check the ${term} before retrying.`;
}
