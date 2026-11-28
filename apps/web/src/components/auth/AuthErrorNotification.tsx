'use client';

import React from 'react';
import { useBrowserSignOut } from '@/lib/auth/browser-sign-out';
import { BlockedNotification } from '@/components/auth/BlockedNotification';
import { INLINE_LINK_TOUCH_TARGET } from '@/components/auth/touch-targets';
import { getProviderById } from '@/lib/auth/provider-metadata';
import { parseSignupStepUpMethodsParam } from '@/lib/auth/redirect-urls';
import {
  SIGN_IN_METHOD_BROWSER_SESSION_REQUIRED_ERROR,
  SIGN_IN_METHOD_CHANGE_ERROR_MESSAGES,
  SIGN_IN_METHOD_CODE_COOLDOWN_ERROR,
  SIGN_IN_METHOD_CODE_INVALID_ERROR,
  SIGN_IN_METHOD_CODE_LOCKED_ERROR,
  SIGN_IN_METHOD_CODE_SEND_FAILED_ERROR,
  SIGN_IN_METHOD_REAUTH_REQUIRED_ERROR,
  SIGN_IN_METHOD_SSO_REQUIRED_ERROR,
} from '@/lib/auth/sign-in-method-change-codes';

/**
 * The title for a sign-in method change page error, or null for any other
 * error. The message comes from the shared map, so every change error reads the
 * same here as it does in a dialog.
 */
function signInMethodChangeErrorTitle(error: string): string | null {
  switch (error) {
    case SIGN_IN_METHOD_BROWSER_SESSION_REQUIRED_ERROR:
      return 'Sign In from a Browser';
    case SIGN_IN_METHOD_REAUTH_REQUIRED_ERROR:
      return 'Sign In Again';
    case SIGN_IN_METHOD_SSO_REQUIRED_ERROR:
      return 'Single Sign-on Required';
    case SIGN_IN_METHOD_CODE_INVALID_ERROR:
      return 'Code Not Accepted';
    case SIGN_IN_METHOD_CODE_LOCKED_ERROR:
      return 'Too Many Incorrect Codes';
    case SIGN_IN_METHOD_CODE_COOLDOWN_ERROR:
      return 'Code Already Sent';
    case SIGN_IN_METHOD_CODE_SEND_FAILED_ERROR:
      return 'Code Not Sent';
    default:
      return null;
  }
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

  if (error === 'BLOCKED') return <BlockedNotification shell={shell} />;

  if (error === 'DIFFERENT-OAUTH')
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title="Error">
          An account already exists with this email, and it already has this type of sign-in method
          linked. Sign in with the original account for that method.
        </ErrorNotificationBox>
      </div>
    );

  if (error === 'DISCOVERY_RATE_LIMITED')
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title="Too Many Attempts">
          Too many sign-in attempts. Please try again later.
        </ErrorNotificationBox>
      </div>
    );

  if (error === 'DISCOVERY_FAILED')
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title="Sign-in Methods Unavailable">
          We could not find your sign-in methods. Please try again.
        </ErrorNotificationBox>
      </div>
    );

  if (error === 'NO_SUPPORTED_SIGN_IN_METHOD')
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title="No Supported Sign-in Method">
          No supported sign-in method is available for this account. Use a different email.
        </ErrorNotificationBox>
      </div>
    );

  if (error === 'MAGIC_LINK_DELIVERY_FAILED')
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title="Magic Link Not Sent">
          We could not send your magic link. Please try again.
        </ErrorNotificationBox>
      </div>
    );

  if (error === 'ACCOUNT-ALREADY-LINKED')
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title="Account Already Linked">
          This account is already linked to another user. Please use a different account or contact
          support if you believe this is an error.
        </ErrorNotificationBox>
      </div>
    );

  if (error === 'PROVIDER-ALREADY-LINKED')
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title="Provider Already Linked">
          You already have this type of account linked. Please unlink the existing account first.
        </ErrorNotificationBox>
      </div>
    );

  if (error === 'LINKING-FAILED')
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title="Account Linking Failed">
          Account linking failed. Please try again or contact support if the problem persists.
        </ErrorNotificationBox>
      </div>
    );

  if (error === 'SIGN-OUT-REQUIRED')
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title="Signed In to Another Account">
          This browser is still signed in to another Kilo account, so the new sign-in did not
          finish. To use a different account, sign out first, then sign in again.
          {!shell && (
            <>
              {' '}
              <button
                type="button"
                // Only this click ends the session; the notice itself never does.
                onClick={() => void signOutBrowser({ callbackUrl: '/users/sign_in' })}
                className={`underline hover:text-red-100 ${INLINE_LINK_TOUCH_TARGET}`}
              >
                Sign out
              </button>
            </>
          )}
        </ErrorNotificationBox>
      </div>
    );

  const signInMethodChangeTitle = signInMethodChangeErrorTitle(error);
  if (signInMethodChangeTitle)
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title={signInMethodChangeTitle}>
          {SIGN_IN_METHOD_CHANGE_ERROR_MESSAGES[error]}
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
        </ErrorNotificationBox>
      </div>
    );

  if (error === 'SIGNUP-RATE-LIMITED')
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title="Signup Blocked">
          Automated account creation was detected and blocked. If this was a mistake, please{' '}
          {shell ? (
            'contact support'
          ) : (
            <a
              href="https://kilo.ai/support"
              className={`underline hover:text-red-100 ${INLINE_LINK_TOUCH_TARGET}`}
            >
              contact support
            </a>
          )}{' '}
          and we&apos;ll get you sorted out.
        </ErrorNotificationBox>
      </div>
    );

  if (error === 'SIGNUP-STEP-UP') {
    const methodNames = parseSignupStepUpMethodsParam(stepUpMethods).map(
      method => getProviderById(method).name
    );
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title="Finish Creating Your Account">
          {methodNames.length > 0
            ? `To create your account, continue with ${new Intl.ListFormat('en', { type: 'disjunction' }).format(methodNames)}.`
            : 'To create your account, continue with a different sign-in method.'}
        </ErrorNotificationBox>
      </div>
    );
  }

  if (error === 'SIGNUP-UNAVAILABLE')
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title="Signup Temporarily Unavailable">
          We couldn&apos;t complete your signup right now. Please try again in a few moments.
        </ErrorNotificationBox>
      </div>
    );

  if (error === 'EMAIL-ALREADY-USED')
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title="Account Already Exists">
          An account already exists for this email address. Try signing in with the original login
          method, or{' '}
          {shell ? (
            'contact support'
          ) : (
            <a
              href="https://kilo.ai/support"
              className={`underline hover:text-red-100 ${INLINE_LINK_TOUCH_TARGET}`}
            >
              contact support
            </a>
          )}{' '}
          if you need help accessing it.
        </ErrorNotificationBox>
      </div>
    );

  if (error === 'EMAIL-REQUIRED')
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title="Email Address Required">
          This sign-in method did not share an email address, so it cannot identify an account. Add
          an email address to the provider, or use a different sign-in method.
        </ErrorNotificationBox>
      </div>
    );

  if (error === 'EMAIL-SIGNUP-DISABLED')
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title="Email Sign-up Is Paused">
          New accounts can&apos;t be created with email right now. Please choose one of the other
          sign-in options. Already have an account? You can still sign in with email.
        </ErrorNotificationBox>
      </div>
    );

  if (error === 'EMAIL-INVALID-FORMAT')
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title="Invalid Email">
          Please enter a valid email address.
        </ErrorNotificationBox>
      </div>
    );

  if (error === 'EMAIL-MUST-BE-LOWERCASE')
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title="Invalid Email">
          Email address must be lowercase for new account signup.
        </ErrorNotificationBox>
      </div>
    );

  if (error === 'EMAIL-CANNOT-CONTAIN-PLUS')
    return (
      <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
        <ErrorNotificationBox title="Invalid Email">
          Email address cannot contain a + character for new account signup.
        </ErrorNotificationBox>
      </div>
    );

  return (
    <div data-error-notification role="alert" aria-live="assertive" aria-atomic="true">
      <ErrorNotificationBox title="Error">
        Oops! Something went wrong trying to log in.
      </ErrorNotificationBox>
    </div>
  );
}

function ErrorNotificationBox({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="relative mx-auto mt-8 mb-8 w-full max-w-sm rounded-lg border-2 border-red-800 bg-red-950/30 p-4">
      <div className="flex items-center">
        <svg className="mr-3 h-5 w-5 text-red-400" fill="currentColor" viewBox="0 0 20 20">
          <path
            fillRule="evenodd"
            d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7 4a1 1 0 11-2 0 1 1 0 012 0zm-1-9a1 1 0 00-1 1v4a1 1 0 102 0V6a1 1 0 00-1-1z"
            clipRule="evenodd"
          />
        </svg>
        <h3 className="font-semibold text-red-200">{title}</h3>
      </div>
      <p className="mt-2 text-red-300">{children}</p>
      <button
        className="absolute top-2 right-2 rounded-md p-1 text-red-600 hover:bg-red-900/50 hover:text-red-200 pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:items-center pointer-coarse:justify-center"
        onClick={() => {
          // Close the notification by hiding it
          const element = document.querySelector('[data-error-notification]') as HTMLElement;
          if (element) {
            element.style.display = 'none';
          }
        }}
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
  );
}
