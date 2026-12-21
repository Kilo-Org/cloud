import type { AuthErrorType } from './auth-error-codes';

/**
 * Shared native-auth wire contracts for the admission recovery hint and the
 * pending-link failure reasons.
 *
 * Both web (which emits them) and mobile (which parses them) read from this
 * module so a server-side addition or rename cannot silently drift: an unknown
 * admission recovery hint is dropped without hiding the error code, and an
 * unknown pending-link failure reason still reports a generic linking failure.
 */

/**
 * The one refused-admission recovery the client may run itself: this device
 * asserted with a key id the server has never stored, so dropping the stored id
 * and attesting a new key repairs it.
 */
export const ADMISSION_RECOVERY_UNKNOWN_KEY = 'IOS_ASSERTION_UNKNOWN_KEY';

export const ADMISSION_RECOVERY_HINTS = [ADMISSION_RECOVERY_UNKNOWN_KEY] as const;

export type AdmissionRecoveryHint = (typeof ADMISSION_RECOVERY_HINTS)[number];

/**
 * Parse a wire recovery hint. Anything this build does not know is dropped so
 * a new server-side hint cannot silently turn on client behavior that does not
 * exist yet, and the caller keeps the auth error code.
 */
export function parseAdmissionRecoveryHint(value: unknown): AdmissionRecoveryHint | undefined {
  return ADMISSION_RECOVERY_HINTS.find(hint => hint === value);
}

const PENDING_LINK_AUTH_ERROR_REASONS = [
  'ACCOUNT-ALREADY-LINKED',
  'PROVIDER-ALREADY-LINKED',
  'LINKING-FAILED',
] as const satisfies readonly AuthErrorType[];

export const PENDING_LINK_FAILURE_REASONS = [
  'EXPIRED',
  'WRONG_ACCOUNT',
  ...PENDING_LINK_AUTH_ERROR_REASONS,
] as const;

export type PendingLinkFailureReason = (typeof PENDING_LINK_FAILURE_REASONS)[number];

/** The generic reason shown when a wire reason is not recognized by this build. */
export const PENDING_LINK_FAILURE_FALLBACK: PendingLinkFailureReason = 'LINKING-FAILED';

/**
 * Coerce a pending-link failure reason from the wire. A reason this build does
 * not know still tells the person the link did not happen, as a generic
 * linking failure.
 */
export function parsePendingLinkFailureReason(value: unknown): PendingLinkFailureReason {
  return (
    PENDING_LINK_FAILURE_REASONS.find(reason => reason === value) ?? PENDING_LINK_FAILURE_FALLBACK
  );
}
