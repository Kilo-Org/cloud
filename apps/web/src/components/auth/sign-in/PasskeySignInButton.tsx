'use client';

import { KeyRound } from 'lucide-react';
import React, { useState } from 'react';

import { SignInButton } from '@/components/auth/SigninButton';
import { INLINE_LINK_TOUCH_TARGET } from '@/components/auth/touch-targets';
import { usePasskeySignIn, type PasskeySignInFailure } from '@/hooks/usePasskeySignIn';
import { useBrowserSignOut } from '@/lib/auth/browser-sign-out';

/**
 * What the user is told after the ceremony did not sign them in. A retryable
 * refusal invites the same button again; a non-retryable one names the way out
 * (the other sign-in methods, which stay on screen) and is never given a retry
 * control of its own.
 */
const FAILURE_MESSAGES: Record<
  Exclude<PasskeySignInFailure, 'different_browser_account' | 'browser_session_ended'>,
  string
> = {
  cancelled: 'Sign-in was cancelled or could not start. Try again.',
  expired: 'That sign-in attempt expired. Try again.',
  no_passkey:
    'No passkey was found on this device. Sign in another way, then add one from Connected Accounts.',
  failed: 'That passkey could not sign you in. Use another sign-in method.',
  browser_session_refused: 'Passkey sign-in could not finish.',
  browser_session_unavailable: 'We could not check your current sign-in. Try again in a moment.',
};

/**
 * The failures the same button can resolve. `cancelled` and `expired` are both
 * fixed by starting a fresh ceremony; the other two name a passkey this device
 * cannot use, so offering the button again would only fail the same way.
 */
const RETRYABLE_FAILURES: Partial<Record<PasskeySignInFailure, true>> = {
  cancelled: true,
  expired: true,
  browser_session_unavailable: true,
};

type PasskeySignInButtonProps = {
  /** Where the other providers land; the passkey path uses the same destination. */
  callbackUrl?: string;
  checkBrowserSession?: boolean;
};

const AFTER_SIGN_IN_PATH = '/users/after-sign-in';

/**
 * Where "Continue" goes once this browser is already signed in: the passkey's own destination
 * when it is the canonical after-sign-in URL the sign-in page builds with
 * `getSignInCallbackUrl` (so its sign-in tracking params survive), and the bare route otherwise,
 * such as the pending-link redemption URL that only completes a link.
 */
export function alreadyCurrentHref(callbackUrl: string | undefined): string {
  if (callbackUrl === undefined) return AFTER_SIGN_IN_PATH;
  const canonical =
    callbackUrl === AFTER_SIGN_IN_PATH ||
    (callbackUrl.startsWith(`${AFTER_SIGN_IN_PATH}?`) && !callbackUrl.includes('#'));
  return canonical ? callbackUrl : AFTER_SIGN_IN_PATH;
}

/**
 * "Sign in with a passkey", offered beside the existing providers.
 *
 * While the client has not yet read the browser's credential API the control's
 * final height is unknown, so its slot is reserved at the button's `h-10`
 * height (growing to the 44px touch target with the button on a coarse
 * pointer); resolving support then swaps in the button (or, with no credential
 * API, nothing) without moving the providers below it.
 *
 * Not rendered at all when the browser has no credential API, and replaced by
 * its message (without the button) once the device has no usable passkey, so
 * neither case leaves a control that can only ever fail.
 */
export function PasskeySignInButton({
  callbackUrl,
  checkBrowserSession,
}: PasskeySignInButtonProps) {
  const {
    isSupported,
    isPending,
    failure,
    alreadyCurrent,
    signInWithPasskey,
    continueWithPasskey,
  } = usePasskeySignIn({
    callbackUrl,
    checkBrowserSession,
  });
  const signOutBrowser = useBrowserSignOut();
  const [isSigningOut, setIsSigningOut] = useState(false);

  // Loading state: reserved slot, same height as the button it may become.
  if (isSupported === null)
    return <div aria-hidden className="h-10 w-full pointer-coarse:min-h-11" />;

  // Empty state: no `window.PublicKeyCredential`, so no dead control appears.
  if (!isSupported) return null;

  if (checkBrowserSession && alreadyCurrent) {
    return (
      <div className="space-y-2">
        <p role="status" className="text-muted-foreground text-sm leading-relaxed">
          This browser is already signed in to this Kilo account.
        </p>
        <button
          type="button"
          onClick={() =>
            void continueWithPasskey().then(confirmed => {
              if (confirmed) window.location.assign(alreadyCurrentHref(callbackUrl));
            })
          }
          className={`text-brand-primary font-medium underline underline-offset-4 ${INLINE_LINK_TOUCH_TARGET}`}
        >
          Continue
        </button>
      </div>
    );
  }

  if (failure === 'different_browser_account' || failure === 'browser_session_ended') {
    if (!checkBrowserSession) return null;
    const differentAccount = failure === 'different_browser_account';
    const signOutLabel = differentAccount ? 'Sign out' : 'Sign out of this browser';
    return (
      <div className="space-y-2">
        <div role="alert" aria-atomic="true">
          <p className="font-medium">
            {differentAccount ? 'Signed In to Another Account' : 'Reset Your Browser Sign-in'}
          </p>
          <p className="text-muted-foreground text-sm leading-relaxed">
            {differentAccount
              ? 'This browser is still signed in to another Kilo account. To use this passkey, sign out first, then sign in again.'
              : 'The previous sign-in is no longer valid. This action signs out whichever account is currently signed in to this browser, even if it changed in another tab.'}
          </p>
        </div>
        {/* The toast retries this same sign-out, so it shares the notice's pending state. */}
        <SignInButton
          onClick={() =>
            void signOutBrowser({
              callbackUrl: '/users/sign_in',
              onStart: () => setIsSigningOut(true),
              onUnfinished: () => setIsSigningOut(false),
            })
          }
          disabled={isSigningOut}
        >
          {isSigningOut ? 'Signing out…' : signOutLabel}
        </SignInButton>
      </div>
    );
  }

  const isRetryable = failure === null || RETRYABLE_FAILURES[failure] === true;

  return (
    <div className="space-y-2">
      {isRetryable && (
        <SignInButton onClick={() => void signInWithPasskey()} disabled={isPending}>
          <KeyRound />
          {isPending ? 'Waiting for your passkey…' : 'Sign in with a passkey'}
        </SignInButton>
      )}
      {failure && (
        <p role="alert" className="text-muted-foreground text-sm leading-relaxed">
          {FAILURE_MESSAGES[failure]}
        </p>
      )}
    </div>
  );
}
