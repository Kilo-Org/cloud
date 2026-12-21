/**
 * Canonical auth error codes emitted by web sign-in/sign-up callbacks and
 * consumed by both the web and mobile auth surfaces.
 *
 * Keep this module runtime-neutral: it is imported by browser, server, and
 * React Native code.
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

export function isAuthErrorType(value: unknown): value is AuthErrorType {
  return typeof value === 'string' && AUTH_ERROR_CODES.some(code => code === value);
}
