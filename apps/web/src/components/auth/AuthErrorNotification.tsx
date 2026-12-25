'use client';

import React, { useState } from 'react';
import { PENDING_LINK_FAILURES, type AuthErrorType } from '@kilocode/app-shared/auth';
import { useBrowserSignOut } from '@/lib/auth/browser-sign-out';
import { BlockedNotification } from '@/components/auth/BlockedNotification';
import { INLINE_LINK_TOUCH_TARGET } from '@/components/auth/touch-targets';
import { getProviderById } from '@/lib/auth/provider-metadata';
import { parseSignupStepUpMethodsParam } from '@/lib/auth/redirect-urls';
import { MAGIC_LINK_EMAIL_ERRORS, type MagicLinkEmailError } from '@/lib/schemas/email';
import {
  SIGN_IN_METHOD_BROWSER_SESSION_REQUIRED_ERROR,
  SIGN_IN_METHOD_CHANGE_ERROR_MESSAGES,
  SIGN_IN_METHOD_CODE_COOLDOWN_ERROR,
  SIGN_IN_METHOD_CODE_INVALID_ERROR,
  SIGN_IN_METHOD_CODE_LOCKED_ERROR,
  SIGN_IN_METHOD_CODE_SEND_FAILED_ERROR,
  SIGN_IN_METHOD_COPY_PENDING_ERROR,
  SIGN_IN_METHOD_REAUTH_REQUIRED_ERROR,
  SIGN_IN_METHOD_SSO_REQUIRED_ERROR,
} from '@/lib/auth/sign-in-method-change-codes';

type ErrorCopyContext = { shell: boolean; stepUpMethods: string | undefined };

type ErrorCopy = {
  title: string;
  body: React.ReactNode | ((context: ErrorCopyContext) => React.ReactNode);
};

/** "contact support", linked except inside the app shell, which renders no link out of itself. */
function contactSupport({ shell }: ErrorCopyContext): React.ReactNode {
  if (shell) return 'contact support';
  return (
    <a
      href="https://kilo.ai/support"
      className={`underline hover:text-red-100 ${INLINE_LINK_TOUCH_TARGET}`}
    >
      contact support
    </a>
  );
}

/** A sign-in method change page error; the message comes from the shared map a dialog also uses. */
function signInMethodChangeCopy(code: string, title: string): ErrorCopy {
  return { title, body: SIGN_IN_METHOD_CHANGE_ERROR_MESSAGES[code] };
}

const INVALID_EMAIL_TITLE = 'Invalid Email';

export const MAGIC_LINK_EMAIL_ERROR_COPY: Readonly<Record<MagicLinkEmailError, ErrorCopy>> = {
  [MAGIC_LINK_EMAIL_ERRORS.INVALID_FORMAT]: {
    title: INVALID_EMAIL_TITLE,
    body: 'Please enter a valid email address.',
  },
  [MAGIC_LINK_EMAIL_ERRORS.LOWERCASE]: {
    title: INVALID_EMAIL_TITLE,
    body: 'Email address must be lowercase for new account signup.',
  },
  [MAGIC_LINK_EMAIL_ERRORS.NO_PLUS]: {
    title: INVALID_EMAIL_TITLE,
    body: 'Email address cannot contain a + character for new account signup.',
  },
};

const AUTH_ERROR_COPY: Readonly<Record<Exclude<AuthErrorType, 'BLOCKED'>, ErrorCopy>> = {
  'DIFFERENT-OAUTH': {
    title: 'Error',
    body: 'An account already exists with this email, and it already has this type of sign-in method linked. Sign in with the original account for that method.',
  },
  [PENDING_LINK_FAILURES.accountAlreadyLinked]: {
    title: 'Account Already Linked',
    body: 'This account is already linked to another user. Please use a different account or contact support if you believe this is an error.',
  },
  [PENDING_LINK_FAILURES.providerAlreadyLinked]: {
    title: 'Provider Already Linked',
    body: 'You already have this type of account linked. Please unlink the existing account first.',
  },
  [PENDING_LINK_FAILURES.linkingFailed]: {
    title: 'Account Linking Failed',
    body: 'Account linking failed. Please try again or contact support if the problem persists.',
  },
  'USER-NOT-FOUND': {
    title: 'Account Not Found',
    body: 'We could not find an account for that email address. Check the address or create a new account.',
  },
  'UNKNOWN-ERROR': {
    title: 'Sign-in Error',
    body: 'An unexpected error occurred while signing in. Please try again.',
  },
  TURNSTILE_REQUIRED: {
    title: 'Verification Required',
    body: 'Complete the security verification to continue signing in.',
  },
  SYSTEM_ERROR: {
    title: 'Something Went Wrong',
    body: 'A system error occurred while signing in. Please try again in a moment.',
  },
  INVALID_VERIFICATION: {
    title: 'Verification Failed',
    body: 'We could not verify your sign-in attempt. Please try again.',
  },
  IP_MISMATCH: {
    title: 'Network Changed',
    body: 'Your network address changed during sign-in. Return to the same network and try again.',
  },
  'SIGNUP-RATE-LIMITED': {
    title: 'Signup Blocked',
    body: context => (
      <>
        Automated account creation was detected and blocked. If this was a mistake, please{' '}
        {contactSupport(context)} and we&apos;ll get you sorted out.
      </>
    ),
  },
  'SIGNUP-STEP-UP': {
    title: 'Finish Creating Your Account',
    body: ({ stepUpMethods }) => {
      const methodNames = parseSignupStepUpMethodsParam(stepUpMethods).map(
        method => getProviderById(method).name
      );
      return methodNames.length > 0
        ? `To create your account, continue with ${new Intl.ListFormat('en', { type: 'disjunction' }).format(methodNames)}.`
        : 'To create your account, continue with a different sign-in method.';
    },
  },
  'SIGNUP-UNAVAILABLE': {
    title: 'Signup Temporarily Unavailable',
    body: "We couldn't complete your signup right now. Please try again in a few moments.",
  },
  'EMAIL-ALREADY-USED': {
    title: 'Account Already Exists',
    body: context => (
      <>
        An account already exists for this email address. Try signing in with the original login
        method, or {contactSupport(context)} if you need help accessing it.
      </>
    ),
  },
  'EMAIL-SIGNUP-DISABLED': {
    title: 'Email Sign-up Is Paused',
    body: "New accounts can't be created with email right now. Please choose one of the other sign-in options. Already have an account? You can still sign in with email.",
  },
  ADMISSION_REQUIRED: {
    title: 'Device Verification Required',
    body: ({ shell }) =>
      shell
        ? 'This device could not be verified. Use another sign-in option or sign in with a web browser on another device.'
        : 'This device could not be verified. Use another sign-in option or try again on another device.',
  },
  SSO_ERROR: {
    title: 'Single Sign-on Required',
    body: "Your organization requires single sign-on. Please sign in with your organization's SSO provider.",
  },
  'EMAIL-REQUIRED': {
    title: 'Email Address Required',
    body: 'This sign-in method did not share an email address, so it cannot identify an account. Add an email address to the provider, or use a different sign-in method.',
  },
  [SIGN_IN_METHOD_SSO_REQUIRED_ERROR]: signInMethodChangeCopy(
    SIGN_IN_METHOD_SSO_REQUIRED_ERROR,
    'Single Sign-on Required'
  ),
};

const EXTRA_ERROR_COPY: Readonly<Record<string, ErrorCopy>> = {
  ...MAGIC_LINK_EMAIL_ERROR_COPY,
  DISCOVERY_RATE_LIMITED: {
    title: 'Too Many Attempts',
    body: 'Too many sign-in attempts. Please try again later.',
  },
  DISCOVERY_FAILED: {
    title: 'Sign-in Methods Unavailable',
    body: 'We could not find your sign-in methods. Please try again.',
  },
  NO_SUPPORTED_SIGN_IN_METHOD: {
    title: 'No Supported Sign-in Method',
    body: 'No supported sign-in method is available for this account. Use a different email.',
  },
  MAGIC_LINK_DELIVERY_FAILED: {
    title: 'Magic Link Not Sent',
    body: 'We could not send your magic link. Please try again.',
  },
  [SIGN_IN_METHOD_BROWSER_SESSION_REQUIRED_ERROR]: signInMethodChangeCopy(
    SIGN_IN_METHOD_BROWSER_SESSION_REQUIRED_ERROR,
    'Sign In from a Browser'
  ),
  [SIGN_IN_METHOD_REAUTH_REQUIRED_ERROR]: signInMethodChangeCopy(
    SIGN_IN_METHOD_REAUTH_REQUIRED_ERROR,
    'Sign In Again'
  ),
  [SIGN_IN_METHOD_CODE_INVALID_ERROR]: signInMethodChangeCopy(
    SIGN_IN_METHOD_CODE_INVALID_ERROR,
    'Code Not Accepted'
  ),
  [SIGN_IN_METHOD_CODE_LOCKED_ERROR]: signInMethodChangeCopy(
    SIGN_IN_METHOD_CODE_LOCKED_ERROR,
    'Too Many Incorrect Codes'
  ),
  [SIGN_IN_METHOD_CODE_COOLDOWN_ERROR]: signInMethodChangeCopy(
    SIGN_IN_METHOD_CODE_COOLDOWN_ERROR,
    'Code Already Sent'
  ),
  [SIGN_IN_METHOD_CODE_SEND_FAILED_ERROR]: signInMethodChangeCopy(
    SIGN_IN_METHOD_CODE_SEND_FAILED_ERROR,
    'Code Not Sent'
  ),
  [SIGN_IN_METHOD_COPY_PENDING_ERROR]: signInMethodChangeCopy(
    SIGN_IN_METHOD_COPY_PENDING_ERROR,
    'Sign-in Methods Not Saved Yet'
  ),
};

const FALLBACK_COPY: ErrorCopy = {
  title: 'Error',
  body: 'Oops! Something went wrong trying to log in.',
};

function authErrorCopy(error: string): ErrorCopy {
  if (Object.hasOwn(AUTH_ERROR_COPY, error)) {
    return AUTH_ERROR_COPY[error as Exclude<AuthErrorType, 'BLOCKED'>];
  }
  if (Object.hasOwn(EXTRA_ERROR_COPY, error)) {
    return EXTRA_ERROR_COPY[error] ?? FALLBACK_COPY;
  }
  return FALLBACK_COPY;
}

export function AuthErrorNotification({
  error,
  stepUpMethods,
  shell = false,
}: {
  error: string;
  /** The untrusted `methods` query value that accompanies `SIGNUP-STEP-UP`. */
  stepUpMethods?: string;
  /** True inside the app shell, which renders no link out of itself. */
  shell?: boolean;
}) {
  const signOutBrowser = useBrowserSignOut();
  const [dismissed, setDismissed] = useState(false);

  if (error === 'BLOCKED') return <BlockedNotification shell={shell} />;
  if (dismissed) return null;

  const copy = authErrorCopy(error);
  const body = typeof copy.body === 'function' ? copy.body({ shell, stepUpMethods }) : copy.body;

  return (
    <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
      <div className="relative mx-auto mt-8 mb-8 w-full max-w-sm rounded-lg border-2 border-red-800 bg-red-950/30 p-4">
        <div className="flex items-center">
          <svg className="mr-3 h-5 w-5 text-red-400" fill="currentColor" viewBox="0 0 20 20">
            <path
              fillRule="evenodd"
              d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7 4a1 1 0 11-2 0 1 1 0 012 0zm-1-9a1 1 0 00-1 1v4a1 1 0 102 0V6a1 1 0 00-1-1z"
              clipRule="evenodd"
            />
          </svg>
          <h3 className="font-semibold text-red-200">{copy.title}</h3>
        </div>
        <p className="mt-2 text-red-300">
          {body}
          {error === SIGN_IN_METHOD_REAUTH_REQUIRED_ERROR && !shell && (
            <>
              {' '}
              <button
                type="button"
                // A signed-in browser skips the sign-in page, so the old
                // session ends first; the new sign-in returns to this page.
                onClick={() =>
                  void signOutBrowser({
                    callbackUrl: `/users/sign_in?callbackPath=${encodeURIComponent(window.location.pathname)}`,
                  })
                }
                className={`underline hover:text-red-100 ${INLINE_LINK_TOUCH_TARGET}`}
              >
                Sign in again
              </button>
            </>
          )}
        </p>
        <button
          type="button"
          className="absolute top-2 right-2 rounded-md p-1 text-red-600 hover:bg-red-900/50 hover:text-red-200 pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:items-center pointer-coarse:justify-center"
          onClick={() => setDismissed(true)}
          aria-label="Close notification"
        >
          <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M6 18L18 6M6 6l12 12"
            />
          </svg>
        </button>
      </div>
    </div>
  );
}
