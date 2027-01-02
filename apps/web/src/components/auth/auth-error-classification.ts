import {
  PENDING_LINK_FAILURES,
  SIGN_IN_METHOD_SSO_REQUIRED_ERROR,
  type AuthErrorType,
} from '@kilocode/app-shared/auth';

/** How an error's body renders without introducing React into this pure module. */
export type AuthErrorBody =
  | { kind: 'text'; text: string }
  | { kind: 'with-support-link'; before: string; after: string }
  | { kind: 'signup-step-up' }
  | { kind: 'admission-required'; shellText: string; webText: string }
  | { kind: 'sign-in-method-change'; code: string };

export type AuthErrorDescriptor = {
  /** Whether a fresh attempt can clear the error. */
  retryable: boolean;
  title: string;
  body: AuthErrorBody;
};

/** Single source of truth for shared auth error guidance; `retryable` matches the copy. */
export const SHARED_AUTH_ERRORS: Readonly<
  Record<Exclude<AuthErrorType, 'BLOCKED'>, AuthErrorDescriptor>
> = {
  'DIFFERENT-OAUTH': {
    retryable: false,
    title: 'Error',
    body: {
      kind: 'text',
      text: 'An account already exists with this email, and it already has this type of sign-in method linked. Sign in with the original account for that method.',
    },
  },
  [PENDING_LINK_FAILURES.accountAlreadyLinked]: {
    retryable: false,
    title: 'Account Already Linked',
    body: {
      kind: 'text',
      text: 'This account is or was linked to another Kilo account. Use a different account.',
    },
  },
  [PENDING_LINK_FAILURES.providerAlreadyLinked]: {
    retryable: false,
    title: 'Provider Already Linked',
    body: {
      kind: 'text',
      text: 'You already have this type of account linked. Please unlink the existing account first.',
    },
  },
  [PENDING_LINK_FAILURES.linkingFailed]: {
    retryable: true,
    title: 'Account Linking Failed',
    body: {
      kind: 'text',
      text: 'Account linking failed. Please try again or contact support if the problem persists.',
    },
  },
  'USER-NOT-FOUND': {
    retryable: false,
    title: 'Account Not Found',
    body: {
      kind: 'text',
      text: 'We could not find an account for that email address. Check the address or create a new account.',
    },
  },
  'UNKNOWN-ERROR': {
    retryable: true,
    title: 'Sign-in Error',
    body: {
      kind: 'text',
      text: 'An unexpected error occurred while signing in. Please try again.',
    },
  },
  TURNSTILE_REQUIRED: {
    retryable: false,
    title: 'Verification Required',
    body: {
      kind: 'text',
      text: 'Complete the security verification to continue signing in.',
    },
  },
  SYSTEM_ERROR: {
    retryable: true,
    title: 'Something Went Wrong',
    body: {
      kind: 'text',
      text: 'A system error occurred while signing in. Please try again in a moment.',
    },
  },
  INVALID_VERIFICATION: {
    retryable: true,
    title: 'Verification Failed',
    body: {
      kind: 'text',
      text: 'We could not verify your sign-in attempt. Please try again.',
    },
  },
  IP_MISMATCH: {
    retryable: true,
    title: 'Network Changed',
    body: {
      kind: 'text',
      text: 'Your network address changed during sign-in. Return to the same network and try again.',
    },
  },
  'SIGNUP-RATE-LIMITED': {
    retryable: false,
    title: 'Signup Blocked',
    body: {
      kind: 'with-support-link',
      before: 'Automated account creation was detected and blocked. If this was a mistake, please ',
      after: " and we'll get you sorted out.",
    },
  },
  'SIGNUP-STEP-UP': {
    retryable: false,
    title: 'Finish Creating Your Account',
    body: { kind: 'signup-step-up' },
  },
  'SIGNUP-UNAVAILABLE': {
    retryable: true,
    title: 'Signup Temporarily Unavailable',
    body: {
      kind: 'text',
      text: "We couldn't complete your signup right now. Please try again in a few moments.",
    },
  },
  'EMAIL-ALREADY-USED': {
    retryable: false,
    title: 'Account Already Exists',
    body: {
      kind: 'with-support-link',
      before:
        'An account already exists for this email address. Try signing in with the original login method, or ',
      after: ' if you need help accessing it.',
    },
  },
  'EMAIL-SIGNUP-DISABLED': {
    retryable: false,
    title: 'Email Sign-up Is Paused',
    body: {
      kind: 'text',
      text: "New accounts can't be created with email right now. Please choose one of the other sign-in options. Already have an account? You can still sign in with email.",
    },
  },
  ADMISSION_REQUIRED: {
    retryable: false,
    title: 'Device Verification Required',
    body: {
      kind: 'admission-required',
      shellText:
        'This device could not be verified. Use another sign-in option or sign in with a web browser on another device.',
      webText:
        'This device could not be verified. Use another sign-in option or try again on another device.',
    },
  },
  SSO_ERROR: {
    retryable: false,
    title: 'Single Sign-on Required',
    body: {
      kind: 'text',
      text: "Your organization requires single sign-on. Please sign in with your organization's SSO provider.",
    },
  },
  'EMAIL-REQUIRED': {
    retryable: false,
    title: 'Email Address Required',
    body: {
      kind: 'text',
      text: 'This sign-in method did not share an email address, so it cannot identify an account. Add an email address to the provider, or use a different sign-in method.',
    },
  },
  [SIGN_IN_METHOD_SSO_REQUIRED_ERROR]: {
    retryable: false,
    title: 'Single Sign-on Required',
    body: { kind: 'sign-in-method-change', code: SIGN_IN_METHOD_SSO_REQUIRED_ERROR },
  },
};

/**
 * NextAuth callback errors outside the shared `AUTH_ERROR_CODES` contract. NextAuth lands these
 * on the sign-in error surface with the exact spelling below, and mobile does not key off them, so
 * they keep their own web-only table.
 */
export const STANDARD_OAUTH_ERRORS: Readonly<Record<string, AuthErrorDescriptor>> = {
  OAuthSignin: {
    retryable: true,
    title: 'Sign-In Failed',
    body: {
      kind: 'text',
      text: 'We could not start sign-in with your provider. Please try again, or choose a different sign-in method.',
    },
  },
  OAuthCallback: {
    retryable: true,
    title: 'Sign-In Could Not Be Completed',
    body: {
      kind: 'text',
      text: 'We could not complete sign-in with your provider. Please try again, or choose a different sign-in method.',
    },
  },
  Callback: {
    retryable: true,
    title: 'Sign-In Could Not Be Completed',
    body: {
      kind: 'text',
      text: 'We could not complete sign-in with your provider. Please try again, or choose a different sign-in method.',
    },
  },
  OAuthAccountNotLinked: {
    retryable: false,
    title: 'Account Already Exists',
    body: {
      kind: 'text',
      text: 'An account with this email already exists with a different sign-in method. Sign in with the method you used to create it, or use a different account.',
    },
  },
  AccessDenied: {
    retryable: false,
    title: 'Access Denied',
    body: {
      kind: 'text',
      text: 'Your sign-in provider denied the request. Use a different sign-in method.',
    },
  },
  access_denied: {
    retryable: false,
    title: 'Access Denied',
    body: {
      kind: 'text',
      text: 'Your sign-in provider denied the request. Use a different sign-in method.',
    },
  },
  OAuthCreateAccount: {
    retryable: false,
    title: 'Account Could Not Be Created',
    body: {
      kind: 'text',
      text: 'We could not create an account with your provider. Please try a different sign-in method.',
    },
  },
  EmailCreateAccount: {
    retryable: false,
    title: 'Account Could Not Be Created',
    body: {
      kind: 'text',
      text: 'We could not create an account with this email. Please try a different sign-in method.',
    },
  },
  EmailSignin: {
    retryable: true,
    title: 'Email Sign-In Failed',
    body: {
      kind: 'text',
      text: 'We could not send or verify your email sign-in link. Please try again.',
    },
  },
  Verification: {
    retryable: false,
    title: 'Verification Link Invalid',
    body: {
      kind: 'text',
      text: 'This sign-in link is invalid or has expired. Please request a new one and try again.',
    },
  },
  Configuration: {
    retryable: false,
    title: 'Sign-In Unavailable',
    body: {
      kind: 'with-support-link',
      before: 'Sign-in is currently unavailable. Please try again later, or ',
      after: ' if the problem continues.',
    },
  },
  SessionRequired: {
    retryable: true,
    title: 'Sign In Required',
    body: {
      kind: 'text',
      text: 'Please sign in to continue.',
    },
  },
};

/** Provider and UTS refusals that carry no specific guidance but cannot clear on a retry. */
const NON_RETRYABLE_FLOW_ERRORS: Readonly<Record<string, true>> = {
  AccountRefused: true,
  account_refused: true,
  'ACCOUNT-DELETED': true,
};

const AUTH_ERROR_DESCRIPTORS: ReadonlyMap<string, AuthErrorDescriptor> = new Map([
  ...Object.entries(STANDARD_OAUTH_ERRORS),
  ...Object.entries(SHARED_AUTH_ERRORS),
]);

/**
 * Resolves an auth error code against the shared and standard tables without consulting the
 * object prototype. Shared guidance takes precedence over standard OAuth guidance.
 */
export function getAuthErrorDescriptor(errorCode: string): AuthErrorDescriptor | undefined {
  return AUTH_ERROR_DESCRIPTORS.get(errorCode);
}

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
    Object.hasOwn(SHARED_AUTH_ERRORS, upper) ||
    Object.hasOwn(NON_RETRYABLE_FLOW_ERRORS, upper)
    ? upper
    : errorCode;
}

/** How a sign-in or sign-up error bounce is shown: blocked, or failed with or without a retry. */
export function classifyAuthError(rawErrorCode: string): AuthErrorClass {
  const errorCode = canonicalAuthErrorCode(rawErrorCode);
  if (errorCode === 'BLOCKED') return { kind: 'blocked' };
  const descriptor = getAuthErrorDescriptor(errorCode);
  if (descriptor) {
    return {
      kind: 'failed',
      specificGuidance: true,
      retryable: descriptor.retryable,
    };
  }
  return {
    kind: 'failed',
    specificGuidance: false,
    retryable: !Object.hasOwn(NON_RETRYABLE_FLOW_ERRORS, errorCode),
  };
}
