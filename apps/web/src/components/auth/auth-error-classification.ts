import { AUTH_ERROR_CODES, type AuthErrorType } from '@kilocode/app-shared/auth';

/** App errors with specific guidance; `true` marks the ones a fresh attempt can clear. */
const APP_ERROR_RETRYABLE: Readonly<
  Record<Exclude<AuthErrorType, typeof AUTH_ERROR_CODES.blocked>, boolean>
> = {
  [AUTH_ERROR_CODES.differentOAuth]: false,
  [AUTH_ERROR_CODES.accountAlreadyLinked]: false,
  [AUTH_ERROR_CODES.providerAlreadyLinked]: false,
  [AUTH_ERROR_CODES.linkingFailed]: true,
  [AUTH_ERROR_CODES.userNotFound]: false,
  [AUTH_ERROR_CODES.unknownError]: true,
  [AUTH_ERROR_CODES.turnstileRequired]: false,
  [AUTH_ERROR_CODES.systemError]: true,
  [AUTH_ERROR_CODES.invalidVerification]: false,
  [AUTH_ERROR_CODES.ipMismatch]: false,
  [AUTH_ERROR_CODES.signupRateLimited]: true,
  [AUTH_ERROR_CODES.signupStepUp]: false,
  [AUTH_ERROR_CODES.signupUnavailable]: true,
  [AUTH_ERROR_CODES.emailAlreadyUsed]: false,
  [AUTH_ERROR_CODES.emailSignupDisabled]: false,
  [AUTH_ERROR_CODES.admissionRequired]: false,
  [AUTH_ERROR_CODES.ssoError]: false,
  [AUTH_ERROR_CODES.emailRequired]: false,
  [AUTH_ERROR_CODES.signInMethodSsoRequired]: false,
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

function isAppErrorCode(code: string): code is keyof typeof APP_ERROR_RETRYABLE {
  return Object.hasOwn(APP_ERROR_RETRYABLE, code);
}

/**
 * The error code as the tables spell it: an app error in any case reads as its upper-case key.
 * Provider codes keep their exact spelling, since none of them is an upper-case key.
 */
export function canonicalAuthErrorCode(errorCode: string): string {
  const upper = errorCode.toUpperCase();
  return upper === AUTH_ERROR_CODES.blocked ||
    isAppErrorCode(upper) ||
    Object.hasOwn(NON_RETRYABLE_FLOW_ERRORS, upper)
    ? upper
    : errorCode;
}

/** How a sign-in or sign-up error bounce is shown: blocked, or failed with or without a retry. */
export function classifyAuthError(rawErrorCode: string): AuthErrorClass {
  const errorCode = canonicalAuthErrorCode(rawErrorCode);
  if (errorCode === AUTH_ERROR_CODES.blocked) return { kind: 'blocked' };
  if (isAppErrorCode(errorCode)) {
    return { kind: 'failed', specificGuidance: true, retryable: APP_ERROR_RETRYABLE[errorCode] };
  }
  return {
    kind: 'failed',
    specificGuidance: false,
    retryable: !Object.hasOwn(NON_RETRYABLE_FLOW_ERRORS, errorCode),
  };
}
