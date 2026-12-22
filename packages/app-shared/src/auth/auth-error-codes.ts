/**
 * Runtime-neutral canonical wire codes for auth errors shared by web and
 * native consumers. Every consumer derives its constants from this map so a
 * rename cannot leave one side preserving a code the other no longer knows.
 */
export const AUTH_ERROR_CODES = {
  blocked: 'BLOCKED',
  differentOAuth: 'DIFFERENT-OAUTH',
  accountAlreadyLinked: 'ACCOUNT-ALREADY-LINKED',
  providerAlreadyLinked: 'PROVIDER-ALREADY-LINKED',
  linkingFailed: 'LINKING-FAILED',
  userNotFound: 'USER-NOT-FOUND',
  unknownError: 'UNKNOWN-ERROR',
  turnstileRequired: 'TURNSTILE_REQUIRED',
  systemError: 'SYSTEM_ERROR',
  invalidVerification: 'INVALID_VERIFICATION',
  ipMismatch: 'IP_MISMATCH',
  signupRateLimited: 'SIGNUP-RATE-LIMITED',
  signupStepUp: 'SIGNUP-STEP-UP',
  signupUnavailable: 'SIGNUP-UNAVAILABLE',
  emailAlreadyUsed: 'EMAIL-ALREADY-USED',
  emailSignupDisabled: 'EMAIL-SIGNUP-DISABLED',
  admissionRequired: 'ADMISSION_REQUIRED',
  ssoError: 'SSO_ERROR',
  emailRequired: 'EMAIL-REQUIRED',
  signInMethodSsoRequired: 'SIGN-IN-METHOD-SSO-REQUIRED',
} as const;

export type AuthErrorType = (typeof AUTH_ERROR_CODES)[keyof typeof AUTH_ERROR_CODES];
