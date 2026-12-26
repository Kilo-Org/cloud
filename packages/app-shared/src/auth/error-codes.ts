import { ADMISSION_REQUIRED, PENDING_LINK_FAILURES } from './native-auth-contract';
import { SIGN_IN_METHOD_SSO_REQUIRED_ERROR } from './sign-in-methods';

/**
 * The shared app-level server auth error codes a sign-in or sign-up surface can
 * show.
 *
 * This tuple is the single runtime source for the shared code contract: web and
 * mobile maps key off `AuthErrorType`, so a code added here must be handled
 * everywhere. Surface-specific codes are outside this contract—NextAuth
 * redirects such as `OAUTH_ERROR` and `SIGN-IN-UNFINISHED`, the remaining
 * sign-in method change page errors, and mobile's lowercase native refusal
 * codes each have their own maps.
 */
export const AUTH_ERROR_CODES = [
  'BLOCKED',
  'DIFFERENT-OAUTH',
  PENDING_LINK_FAILURES.accountAlreadyLinked,
  PENDING_LINK_FAILURES.providerAlreadyLinked,
  PENDING_LINK_FAILURES.linkingFailed,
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
  ADMISSION_REQUIRED,
  'SSO_ERROR',
  'EMAIL-REQUIRED',
  SIGN_IN_METHOD_SSO_REQUIRED_ERROR,
] as const;

export type AuthErrorType = (typeof AUTH_ERROR_CODES)[number];

/** Whether `value` is one of the canonical shared auth error codes. */
export function isAuthErrorCode(value: unknown): value is AuthErrorType {
  return typeof value === 'string' && AUTH_ERROR_CODES.some(code => code === value);
}
