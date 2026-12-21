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

export const PENDING_LINK_FAILURE_EXPIRED = 'EXPIRED';
export const PENDING_LINK_FAILURE_WRONG_ACCOUNT = 'WRONG_ACCOUNT';
export const PENDING_LINK_FAILURE_ACCOUNT_ALREADY_LINKED = 'ACCOUNT-ALREADY-LINKED';
export const PENDING_LINK_FAILURE_PROVIDER_ALREADY_LINKED = 'PROVIDER-ALREADY-LINKED';
export const PENDING_LINK_FAILURE_LINKING_FAILED = 'LINKING-FAILED';

export const PENDING_LINK_FAILURE_REASONS = [
  PENDING_LINK_FAILURE_EXPIRED,
  PENDING_LINK_FAILURE_WRONG_ACCOUNT,
  PENDING_LINK_FAILURE_ACCOUNT_ALREADY_LINKED,
  PENDING_LINK_FAILURE_PROVIDER_ALREADY_LINKED,
  PENDING_LINK_FAILURE_LINKING_FAILED,
] as const;

export type PendingLinkFailureReason = (typeof PENDING_LINK_FAILURE_REASONS)[number];

/** Named access to the failure reasons for consumers that handle several of them. */
export const PENDING_LINK_FAILURES = {
  expired: PENDING_LINK_FAILURE_EXPIRED,
  wrongAccount: PENDING_LINK_FAILURE_WRONG_ACCOUNT,
  accountAlreadyLinked: PENDING_LINK_FAILURE_ACCOUNT_ALREADY_LINKED,
  providerAlreadyLinked: PENDING_LINK_FAILURE_PROVIDER_ALREADY_LINKED,
  linkingFailed: PENDING_LINK_FAILURE_LINKING_FAILED,
} as const;

/** The generic reason shown when a wire reason is not recognized by this build. */
export const PENDING_LINK_FAILURE_FALLBACK: PendingLinkFailureReason =
  PENDING_LINK_FAILURE_LINKING_FAILED;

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
