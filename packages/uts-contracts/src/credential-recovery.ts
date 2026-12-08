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
 * token for the same scope, minted from their live browser session after a passkey step-up.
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
 * write that carries an older version reads as stale.
 */
export const ClearCredentialRecoveryRequestSchema = z.strictObject({
  subject: SubjectSchema,
  source_version: SourceVersionSchema,
});
export type ClearCredentialRecoveryRequest = z.infer<typeof ClearCredentialRecoveryRequestSchema>;

/**
 * What the route answers: the account it cleared. An account that is not quarantined, or missing,
 * is a refusal (`not_quarantined`, `unknown_subject`); a block less than a minute old is
 * `unblock_too_soon` with a `Retry-After`, the same rule the app's own unblock keeps.
 */
export const ClearCredentialRecoveryAnswerSchema = z.strictObject({
  subject: SubjectSchema,
});
export type ClearCredentialRecoveryAnswer = z.infer<typeof ClearCredentialRecoveryAnswerSchema>;
