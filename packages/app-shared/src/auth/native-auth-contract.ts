/**
 * Shared native-auth wire contracts for native admission payloads, the
 * admission recovery hint, and the pending-link failure reasons.
 *
 * Both web (which emits them) and mobile (which parses them) read from this
 * module so a server-side addition or rename cannot silently drift: an unknown
 * admission recovery hint is dropped without hiding the error code, and an
 * unknown pending-link failure reason still reports a generic linking failure.
 */

import { z } from 'zod';

/** Platforms a native admission payload may be produced on. */
export const ADMISSION_PLATFORMS = ['ios', 'android'] as const;

/** Platform a native admission payload was produced on. */
export type AdmissionPlatform = (typeof ADMISSION_PLATFORMS)[number];

/** Proof kind: a fresh key attestation, or an assertion over a stored key. */
export type AdmissionKind = 'attestation' | 'assertion';

/**
 * Admission payload as received from the mobile client.
 *
 * Plan contract:
 *   admission: { platform: 'ios'|'android', kind: 'attestation'|'assertion',
 *                challenge: string, payload: string, keyId?: string }
 */
export type AdmissionPayload = {
  platform: AdmissionPlatform;
  kind: AdmissionKind;
  challenge: string;
  /** Base64-encoded platform-specific data (attestation, assertion, or integrity token) */
  payload: string;
  /** Required for iOS attestation and assertion */
  keyId?: string;
};

/**
 * Proof a non-production device sends when it cannot attest at all (simulator,
 * emulator without Play Services). Accepted only when the process is not
 * production and `NATIVE_ADMISSION_DEV_SENTINEL` is `true`; the branch skips
 * the platform verifier and persists no key.
 */
export const DEV_SENTINEL_PAYLOAD = 'native-admission-dev-sentinel';

/** Wire shape of the server admission challenge response. */
export const AdmissionChallengeResponseSchema = z.object({ challenge: z.string().min(1) });

/** Wire shape of the admission challenge request body. */
export const AdmissionChallengeRequestSchema = z.object({
  platform: z.enum(ADMISSION_PLATFORMS),
});

/** The wire error code for a request that lacks an accepted native admission proof. */
export const ADMISSION_REQUIRED = 'ADMISSION_REQUIRED' as const;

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

/** The refusal codes the frozen native refresh route returns with HTTP 401. */
export const REFRESH_REFUSAL_CODES = [
  'INVALID_REFRESH_TOKEN',
  'SESSION_REVOKED',
  'USER_BLOCKED',
] as const;

export type RefreshRefusalCode = (typeof REFRESH_REFUSAL_CODES)[number];

/** Wire shape of a native refresh 401 refusal body. */
export const RefreshRefusalBodySchema = z.object({
  error: z.enum(REFRESH_REFUSAL_CODES),
});

/**
 * Wire shape of the pending-link offer emitted by POST /api/auth/native/token
 * on an eligible DIFFERENT-OAUTH refusal. `provider` and `methods` stay open
 * non-empty strings so older clients accept newly introduced provider ids.
 */
export const PendingLinkOfferSchema = z.object({
  token: z.string().min(1),
  provider: z.string().min(1),
  email: z.string().min(1),
  methods: z.array(z.string().min(1)),
  emailCode: z.boolean(),
  expiresAt: z.iso.datetime({ offset: true }),
});

/** Wire shape of the pending-link offer as exchanged over HTTP. */
export type PendingLinkOfferWire = z.infer<typeof PendingLinkOfferSchema>;
