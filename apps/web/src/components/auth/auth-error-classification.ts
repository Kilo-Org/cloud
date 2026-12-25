import {
  PENDING_LINK_FAILURES,
  SIGN_IN_METHOD_SSO_REQUIRED_ERROR,
  type AuthErrorType,
} from '@kilocode/app-shared/auth';

/** App errors with specific guidance; `true` marks the ones a fresh attempt can clear. */
const APP_ERROR_RETRYABLE: Readonly<Record<Exclude<AuthErrorType, 'BLOCKED'>, boolean>> = {
  'DIFFERENT-OAUTH': false,
  [PENDING_LINK_FAILURES.accountAlreadyLinked]: false,
  [PENDING_LINK_FAILURES.providerAlreadyLinked]: false,
  [PENDING_LINK_FAILURES.linkingFailed]: true,
  'USER-NOT-FOUND': false,
  'UNKNOWN-ERROR': true,
  TURNSTILE_REQUIRED: false,
  SYSTEM_ERROR: true,
  INVALID_VERIFICATION: false,
  IP_MISMATCH: false,
  'SIGNUP-RATE-LIMITED': true,
  'SIGNUP-STEP-UP': false,
  'SIGNUP-UNAVAILABLE': true,
  'EMAIL-ALREADY-USED': false,
  'EMAIL-SIGNUP-DISABLED': false,
  ADMISSION_REQUIRED: false,
  SSO_ERROR: false,
  'EMAIL-REQUIRED': false,
  [SIGN_IN_METHOD_SSO_REQUIRED_ERROR]: false,
};

/** Provider and UTS refusals that carry no specific guidance but cannot clear on a retry. */
const NON_RETRYABLE_FLOW_ERRORS: Readonly<Record<string, true>> = {
  AccessDenied: true,
  access_denied: true,
  Configuration: true,
  Verification: true,
  AccountRefused: true,
  account_refused: true,
  'ACCOUNT-DELETED': true,
};

export type AuthErrorClass =
  | { kind: 'blocked' }
  | { kind: 'failed'; specificGuidance: boolean; retryable: boolean };

/**
 * The error code as the tables spell it: an app error in any case reads as its upper-case key.
 * Provider codes keep their exact spelling, since none of them is an upper-case key.
 */
export function canonicalAuthErrorCode(errorCode: string): string {
  const upper = errorCode.toUpperCase();
  return upper === 'BLOCKED' ||
    Object.hasOwn(APP_ERROR_RETRYABLE, upper) ||
    Object.hasOwn(NON_RETRYABLE_FLOW_ERRORS, upper)
    ? upper
    : errorCode;
}

/** How a sign-in or sign-up error bounce is shown: blocked, or failed with or without a retry. */
export function classifyAuthError(rawErrorCode: string): AuthErrorClass {
  const errorCode = canonicalAuthErrorCode(rawErrorCode);
  if (errorCode === 'BLOCKED') return { kind: 'blocked' };
  if (Object.hasOwn(APP_ERROR_RETRYABLE, errorCode)) {
    return {
      kind: 'failed',
      specificGuidance: true,
      retryable: APP_ERROR_RETRYABLE[errorCode as Exclude<AuthErrorType, 'BLOCKED'>],
    };
  }
  return {
    kind: 'failed',
    specificGuidance: false,
    retryable: !Object.hasOwn(NON_RETRYABLE_FLOW_ERRORS, errorCode),
  };
}
