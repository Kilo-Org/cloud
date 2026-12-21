/**
 * Google Play Integrity protocol contract shared by the web admission verifier
 * and UTS attestation: endpoints, OAuth scope, body limits, token refresh
 * margin, verdict labels, and verdict freshness bounds.
 */

/** Where the decode and the service account's token exchange go. */
export type PlayIntegrityEndpoints = { tokenUri: string; apiBase: string };

/** Google's endpoints, the only ones a deployed environment uses. */
export const GOOGLE_PLAY_INTEGRITY_ENDPOINTS: PlayIntegrityEndpoints = {
  tokenUri: 'https://oauth2.googleapis.com/token',
  apiBase: 'https://playintegrity.googleapis.com/v1',
};

export const PLAY_INTEGRITY_SCOPE = 'https://www.googleapis.com/auth/playintegrity';

/** Google's answers are small documents; a larger body is never held whole in memory. */
export const PLAY_INTEGRITY_TOKEN_BODY_MAX_BYTES = 16 * 1024;
export const PLAY_INTEGRITY_DECODE_BODY_MAX_BYTES = 64 * 1024;

/** A cached access token is replaced this long before it expires. */
export const PLAY_INTEGRITY_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/** App recognition verdicts the verifiers distinguish by name. */
export const PLAY_INTEGRITY_APP_RECOGNIZED = 'PLAY_RECOGNIZED';
export const PLAY_INTEGRITY_APP_UNRECOGNIZED_VERSION = 'UNRECOGNIZED_VERSION';
export const PLAY_INTEGRITY_APP_UNEVALUATED = 'UNEVALUATED';

/** The device integrity label every accepted verdict must contain. */
export const PLAY_INTEGRITY_REQUIRED_DEVICE_LABEL = 'MEETS_DEVICE_INTEGRITY';

/** Integrity labels Google may put in `deviceRecognitionVerdict`. */
export const PLAY_INTEGRITY_KNOWN_DEVICE_LABELS = [
  PLAY_INTEGRITY_REQUIRED_DEVICE_LABEL,
  'MEETS_BASIC_INTEGRITY',
  'MEETS_STRONG_INTEGRITY',
  'MEETS_VIRTUAL_INTEGRITY',
] as const;

/** How old a verdict may be, and how far ahead of this clock. */
export const PLAY_INTEGRITY_VERDICT_MAX_AGE_MS = 5 * 60 * 1000;
export const PLAY_INTEGRITY_VERDICT_MAX_SKEW_MS = 60 * 1000;

/** Whether a verdict timestamp is within the shared age and skew window. */
export function isPlayIntegrityVerdictFresh(timestampMillis: number, nowMs: number): boolean {
  const age = nowMs - timestampMillis;
  return age <= PLAY_INTEGRITY_VERDICT_MAX_AGE_MS && age >= -PLAY_INTEGRITY_VERDICT_MAX_SKEW_MS;
}
