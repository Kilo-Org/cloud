/**
 * Canonical auth error codes shared across web and mobile. These are wire
 * values: add new codes, never rename or remove an existing one.
 */
export const AUTH_ERROR_CODES = [
  'BLOCKED',
  'DIFFERENT-OAUTH',
  'ACCOUNT-ALREADY-LINKED',
  'PROVIDER-ALREADY-LINKED',
  'LINKING-FAILED',
  'USER-NOT-FOUND',
  'UNKNOWN-ERROR',
  'TURNSTILE_REQUIRED',
  'SYSTEM_ERROR',
  'INVALID_VERIFICATION',
  'IP_MISMATCH',
  'SIGNUP-RATE-LIMITED',
  'SIGNUP-STEP-UP',
  'SIGNUP-UNAVAILABLE',
  'EMAIL-ALREADY-USED',
  'EMAIL-SIGNUP-DISABLED',
  'ADMISSION_REQUIRED',
  'SSO_ERROR',
  'EMAIL-REQUIRED',
  'SIGN-IN-METHOD-SSO-REQUIRED',
] as const;

export type AuthErrorType = (typeof AUTH_ERROR_CODES)[number];
