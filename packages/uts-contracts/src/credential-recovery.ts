import { z } from 'zod';
import { SourceVersionSchema, SubjectSchema } from './subjects';

/**
 * The clear of one account's credential-recovery quarantine.
 *
 * When an authority sync blocks an account because its credentials moved beyond what the sync can
 * prove (`credential_recovery_required`), only a staff action lifts the block: the app's unblock
 * path refuses it on purpose, so a broken mirror can never reopen a quarantined account on its
 * own. `POST /internal/recovery/clear` is that staff action. It runs the `uts_owner`-owned
 * `uts.clear_credential_recovery` (0051) on the operator connection, which writes the operation
 * receipt, the audit row naming the operator, the account's own `unblocked_account` feed entry and
 * the account update in one transaction, and then publishes the feed entry.
 *
 * Two credentials are required, so neither side alone can clear a quarantine: an STS service token
 * for `uts:recovery.clear` from the `web` workload, and the approving operator's own UTS access
 * token for the same scope, minted from their live browser session after the Web guard's
 * target-bound passkey step-up.
 */
export const UTS_RECOVERY_CLEAR_PATH = '/internal/recovery/clear';

/** The one STS scope of the route; its audience is `uts` (`UTS_INTERNAL_AUDIENCE`). */
export const UTS_RECOVERY_CLEAR_SCOPE = 'uts:recovery.clear';

/**
 * The header carrying the approving operator's own UTS access token for the route's scope. It is
 * the same header the emergency signing-key removal reads: one operator credential serves both
 * staff routes.
 */
export const UTS_RECOVERY_STAFF_TOKEN_HEADER = 'X-Uts-Staff-Authorization';

/**
 * The clear request: the account whose quarantine the operator lifts, and the app's authority
 * version for it. The version is the identity store's floor, never a fabricated value: the write
 * raises the account's `status_version` to it and names it in the operation receipt, so a mirror
 * write that carries an older version reads as stale. An account already past that version (a
 * newer block committed meanwhile) refuses the clear as `stale_version` instead of overriding it.
 */
export const ClearCredentialRecoveryRequestSchema = z.strictObject({
  subject: SubjectSchema,
  source_version: SourceVersionSchema,
  /**
   * The receipt key, stable across HTTP retries: the caller mints it once per operator action and
   * sends the same one again, so a retry after a 503 answers the operation's own receipt instead
   * of clearing twice.
   */
  operation_id: z.uuid(),
});
export type ClearCredentialRecoveryRequest = z.infer<typeof ClearCredentialRecoveryRequestSchema>;

/**
 * The refusals the route answers with 409, by name: an account that needs no clear, one the store
 * does not hold, one with a prepared authority hold, an unresolved mailbox move, or an authority
 * version that moved past the caller's (`stale_version`). `operation_conflict` is the receipt key
 * the caller already used to clear: a newer quarantine holds the account again, so the old
 * operation is terminal and the caller must start a new one rather than replay it. The block's
 * 60-second floor is a separate answer (`block_too_recent`) so an outage or a failed feed publish
 * is never a wait.
 */
export const UTS_RECOVERY_CLEAR_REFUSAL_ERRORS = [
  'unknown_subject',
  'not_quarantined',
  'hold_active',
  'mailbox_pending',
  'stale_version',
  'operation_conflict',
] as const;
export type UtsRecoveryClearRefusal = (typeof UTS_RECOVERY_CLEAR_REFUSAL_ERRORS)[number];

/** The one refusal that carries a wait: the account's block is younger than the 60-second floor. */
export const UTS_RECOVERY_CLEAR_BLOCK_TOO_RECENT = 'block_too_recent';

/**
 * The refusal body: one named refusal, and the `retry_after_seconds` the block floor names. The
 * wait is a body field, not only a `Retry-After` header, so a caller distinguishes the floor from
 * a 503 outage.
 */
export const ClearCredentialRecoveryRefusalSchema = z.strictObject({
  error: z.enum([...UTS_RECOVERY_CLEAR_REFUSAL_ERRORS, UTS_RECOVERY_CLEAR_BLOCK_TOO_RECENT]),
  retry_after_seconds: z.number().int().min(1).max(3_600).optional(),
});
export type ClearCredentialRecoveryRefusal = z.infer<typeof ClearCredentialRecoveryRefusalSchema>;

/**
 * What the route answers: the account it cleared. An account that is not quarantined, or missing,
 * is a refusal (`not_quarantined`, `unknown_subject`); a prepared authority hold or an unresolved
 * mailbox move is `hold_active` / `mailbox_pending`; a block less than a minute old is
 * `block_too_recent` with its `retry_after_seconds`, the same rule the app's own unblock keeps.
 */
export const ClearCredentialRecoveryAnswerSchema = z.strictObject({
  subject: SubjectSchema,
  /**
   * Whether this call answered the receipt an earlier call committed (`true`) or performed the
   * clear now (`false`). The Web repair advances the mirror only for a first clear.
   */
  replayed: z.boolean(),
});
export type ClearCredentialRecoveryAnswer = z.infer<typeof ClearCredentialRecoveryAnswerSchema>;
