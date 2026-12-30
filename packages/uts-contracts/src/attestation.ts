import { z } from 'zod';

/**
 * Device attestation of the mobile app `kilo-mobile` (design 5.5, decision Q67). The app proves at
 * its code exchange (`POST /token`, `grant_type=authorization_code`) that a genuine build of the
 * app on a genuine device holds the code: iOS with App Attest, Android with a Play Integrity
 * standard request. The proof is bound to the authorization code, so it is fresh (a code lives 60
 * seconds), it names one authorization request (the code is bound to its PKCE challenge, redirect
 * URI and DPoP key), and it cannot be used for another code.
 *
 * The challenge is the lowercase hex SHA-256 of the UTF-8 bytes of
 * `UTS_ATTESTATION_CHALLENGE_LABEL` followed by the code as the redirect delivered it
 * (`attestationChallengeInput`). The app hands that 64-character string to the platform:
 *
 * * iOS, when the install holds no App Attest key for UTS (first sign-in, or after
 *   `attestation_required`): generate a new key and attest it over the challenge
 *   (`attestKeyAsync(keyId, challenge)`, which signs `SHA-256(UTF-8(challenge))` as the client data
 *   hash); store the key id at once, before the exchange; send `attestation_type=app_attest_key`,
 *   `attestation_key_id` = the key id as Apple returns it (standard base64), `attestation` = the
 *   attestation object in standard base64.
 * * iOS, every other sign-in: an assertion with the stored key over the challenge
 *   (`generateAssertionAsync(keyId, challenge)`); send `attestation_type=app_attest_assertion`,
 *   the key id and the assertion in standard base64. Once `attestKeyAsync` ran for a key, the app
 *   sends only assertions for it, also when the attestation's answer was lost; it attests a new key
 *   only after `attestation_required`.
 * * Android: a Play Integrity standard request whose `requestHash` is the 64-character challenge
 *   itself (`requestIntegrityCheckAsync(challenge)`, no further hashing); send
 *   `attestation_type=play_integrity` and `attestation` = the integrity token as returned, with no
 *   key id.
 *
 * A retry of the same exchange (same code, verifier and DPoP key, a fresh proof) needs no new
 * attestation once one was accepted for the code; UTS verifies each code's attestation once. An
 * `attestation_required` answer leaves the code usable while it lasts.
 */

/** The label the challenge hashes before the code. */
export const UTS_ATTESTATION_CHALLENGE_LABEL = 'kilo-uts-attestation-v1:';

/** The text whose SHA-256, in lowercase hex, is the attestation challenge of `code`. */
export function attestationChallengeInput(code: string): string {
  return `${UTS_ATTESTATION_CHALLENGE_LABEL}${code}`;
}

/**
 * The label of the native email start's attestation challenge. It is a label of its own, so a
 * proof for an email start can never be replayed at `POST /token` and a code's proof can never
 * start an email: the two hashed inputs never coincide.
 */
export const UTS_EMAIL_START_ATTESTATION_CHALLENGE_LABEL = 'kilo-uts-email-start-attestation-v1:';

/** The text whose SHA-256, in lowercase hex, is the attestation challenge of an email start. */
export function emailStartAttestationChallengeInput(challenge: string): string {
  return `${UTS_EMAIL_START_ATTESTATION_CHALLENGE_LABEL}${challenge}`;
}

/** The token-request parameters that carry the attestation. */
export const UTS_ATTESTATION_PARAMS = {
  type: 'attestation_type',
  proof: 'attestation',
  keyId: 'attestation_key_id',
} as const;

/**
 * OAuth 2.0 Attestation-Based Client Authentication (draft-ietf-oauth-attestation-based-client-auth):
 * the two request headers, their JWT `typ` values, and the token endpoint auth method name.
 */
export const UTS_CLIENT_ATTESTATION_HEADERS = {
  attestation: 'OAuth-Client-Attestation',
  pop: 'OAuth-Client-Attestation-PoP',
} as const;
export const UTS_CLIENT_ATTESTATION_TYP = 'oauth-client-attestation+jwt';
export const UTS_CLIENT_ATTESTATION_POP_TYP = 'oauth-client-attestation-pop+jwt';
export const UTS_ATTEST_JWT_CLIENT_AUTH = 'attest_jwt_client_auth';
export const UTS_CHALLENGE_PATH = '/attestation/challenge';
export const UTS_CLIENT_ATTESTATION_CHALLENGE_HEADER = 'OAuth-Client-Attestation-Challenge';

export const UTS_EMAIL_START_ATTESTATION_TYPES = [
  'app_attest_key',
  'app_attest_assertion',
  'play_integrity',
] as const;
export const UtsEmailStartAttestationTypeSchema = z.enum(UTS_EMAIL_START_ATTESTATION_TYPES);
export type UtsEmailStartAttestationType = z.infer<typeof UtsEmailStartAttestationTypeSchema>;

export const UTS_ATTESTATION_TYPES = [...UTS_EMAIL_START_ATTESTATION_TYPES, 'e2e_ed25519'] as const;
export const UtsAttestationTypeSchema = z.enum(UTS_ATTESTATION_TYPES);
export type UtsAttestationType = z.infer<typeof UtsAttestationTypeSchema>;

/** Whether an attestation type carries no device key id: Play Integrity and the E2E test type. */
export const UTS_ATTESTATION_KEYLESS = {
  app_attest_key: false,
  app_attest_assertion: false,
  play_integrity: true,
  e2e_ed25519: true,
} as const satisfies Record<UtsAttestationType, boolean>;

export type UtsKeylessAttestationType = {
  [T in UtsAttestationType]: (typeof UTS_ATTESTATION_KEYLESS)[T] extends true ? T : never;
}[UtsAttestationType];

export const UTS_KEYLESS_ATTESTATION_TYPES = UTS_ATTESTATION_TYPES.filter(
  (type): type is UtsKeylessAttestationType => UTS_ATTESTATION_KEYLESS[type]
);

export function isKeylessAttestationType(
  type: UtsAttestationType
): type is UtsKeylessAttestationType {
  return UTS_ATTESTATION_KEYLESS[type];
}

/**
 * The longest `attestation` value, in characters: an App Attest attestation object with its
 * certificate chain and receipt, or a Play Integrity token, stays well inside it.
 */
export const UTS_MAX_ATTESTATION_CHARS = 16 * 1024;

/**
 * Authorization-request parameter requesting Turnstile-verified interactive browser admission for
 * `kilo-mobile` instead of device attestation at `/token`. Accepted only for `kilo-mobile` with
 * value `UTS_MOBILE_BROWSER_ADMISSION_VALUE`.
 */
export const UTS_MOBILE_BROWSER_ADMISSION_PARAM = 'mobile_admission';
export const UTS_MOBILE_BROWSER_ADMISSION_VALUE = 'browser_verified';

/**
 * Response header set alongside `invalid_grant` when UTS refuses a terminal device attestation
 * proof, so mobile clients can distinguish device refusal from unrelated grant errors without
 * parsing prose.
 */
export const UTS_ATTESTATION_REFUSAL_HEADER = 'X-Kilo-Attestation-Refused';
