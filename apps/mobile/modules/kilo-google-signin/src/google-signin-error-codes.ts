// generated from google-signin-error-codes.json; do not edit by hand.

export const GOOGLE_SIGN_IN_ERROR_CODES = {
  invalidArgument: 'ERR_GOOGLE_SIGN_IN_INVALID_ARGUMENT',
  noActivity: 'ERR_GOOGLE_SIGN_IN_NO_ACTIVITY',
  noPresenter: 'ERR_GOOGLE_SIGN_IN_NO_PRESENTER',
  canceled: 'ERR_GOOGLE_SIGN_IN_CANCELED',
  missingToken: 'ERR_GOOGLE_SIGN_IN_MISSING_TOKEN',
  unavailable: 'ERR_GOOGLE_SIGN_IN_UNAVAILABLE',
  failed: 'ERR_GOOGLE_SIGN_IN_FAILED',
} as const;

export type GoogleSignInErrorCode =
  (typeof GOOGLE_SIGN_IN_ERROR_CODES)[keyof typeof GOOGLE_SIGN_IN_ERROR_CODES];
