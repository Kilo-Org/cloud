'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { utsStartPath } from '@/lib/auth/uts-start-path';
import { useBrowserSignOut } from '@/lib/auth/browser-sign-out';
import {
  EMAIL_VERIFICATION_CODE_LENGTH,
  PENDING_LINK_ERROR_CODES,
  PendingLinkClientSummarySchema,
  PendingLinkCompleteResponseSchema,
  PendingLinkErrorResponseSchema,
  PendingLinkVerifyResponseSchema,
  type PendingLinkClientSummary,
} from '@kilocode/app-shared/auth';
import { getProviderById } from '@/lib/auth/provider-metadata';
import { SHARED_AUTH_ERRORS } from '@/components/auth/auth-error-classification';
import { SignInButton } from '@/components/auth/SigninButton';
import {
  CHATGPT_LINK_NOTICE,
  SignInMethodCodeDialog,
  SignInMethodCodeStepError,
  type SignInMethodChallenge,
} from '@/components/profile/SignInMethodCodeDialog';
import {
  SIGN_IN_METHOD_CHANGE_ERROR_MESSAGES,
  SIGN_IN_METHOD_REAUTH_REQUIRED_ERROR,
  SignInMethodChangeRefusedError,
  isSignInMethodChangeRefusalCode,
  signInMethodChangeErrorMessage,
} from '@/lib/auth/sign-in-method-change-codes';

// UTS owns provider selection and Turnstile. The app's after-sign-in page validates
// the pending link destination because the issuer cannot return directly to an API.
const COMPLETE_URL = '/api/auth/pending-link/complete';
const SIGN_IN_TO_COMPLETE_URL = utsStartPath({ callbackPath: COMPLETE_URL }, null);
const {
  accountAlreadyLinked,
  providerAlreadyLinked,
  expired,
  wrongAccount,
  linkingFailed,
  sessionRequired,
  sessionUnavailable,
  codeNotRequested,
  codeInProgress,
  invalidCode,
  tooManyAttempts,
  tooManyCodes,
  rateLimited,
  emailCodeNotAllowed,
  emailDeliveryFailed,
  blocked,
  invalidOrigin,
} = PENDING_LINK_ERROR_CODES;
const TERMINAL_ERRORS = [accountAlreadyLinked, providerAlreadyLinked] as const;
type TerminalError = (typeof TERMINAL_ERRORS)[number];

function isTerminalError(error: string | undefined): error is TerminalError {
  return TERMINAL_ERRORS.some(code => code === error);
}

function sharedAuthErrorText(
  code: typeof linkingFailed | typeof accountAlreadyLinked | typeof providerAlreadyLinked
): string {
  const { body } = SHARED_AUTH_ERRORS[code];
  return body.kind === 'text' ? body.text : '';
}

/** The message shown for each error code the pending-link routes return. */
export function pendingLinkErrorMessage(error: string): string {
  switch (error) {
    case sessionRequired:
      return 'Sign in first, then come back to finish adding this method.';
    case sessionUnavailable:
      return 'Your sign-in could not be checked. Nothing changed and this request is kept. Try again.';
    case wrongAccount:
      return 'You signed in with a different account.';
    case linkingFailed:
    case accountAlreadyLinked:
    case providerAlreadyLinked:
      return sharedAuthErrorText(error);
    case expired:
      return 'This request has expired. Start again from sign-in.';
    case codeNotRequested:
      return 'Request a code first, then enter it here.';
    case codeInProgress:
      return 'This code is being verified. Wait a moment and try again.';
    case invalidCode:
      return 'That code is not correct. Try again.';
    case tooManyAttempts:
      return 'Too many incorrect codes. Request a new code.';
    case tooManyCodes:
      return 'No more codes can be sent for this request. Sign in with an existing method, or start again.';
    case rateLimited:
      return 'Too many codes requested. Wait a few minutes and try again.';
    case emailCodeNotAllowed:
      return 'A code cannot be sent for this account. Sign in with an existing method.';
    case emailDeliveryFailed:
      return 'The code could not be sent. Try again.';
    case blocked:
      return 'This account cannot sign in.';
    case invalidOrigin:
      return 'This confirmation could not be verified. Try again from this page.';
    default:
      return 'Something went wrong. Try again.';
  }
}

type Summary = PendingLinkClientSummary;
export type PendingLinkInitialView =
  | { kind: 'expired' }
  | { kind: 'ready'; summary: Summary }
  | { kind: 'load-error' };
type ViewState = { kind: 'loading' } | PendingLinkInitialView;

function resolveInitialView(initialView: PendingLinkInitialView): PendingLinkInitialView {
  if (initialView.kind !== 'ready') return initialView;
  if (new Date(initialView.summary.expiresAt).getTime() <= Date.now()) {
    return { kind: 'expired' };
  }
  return initialView;
}

export function PendingLinkForm({
  initialError,
  confirm = false,
  initialView,
}: {
  initialError?: string;
  confirm?: boolean;
  initialView?: PendingLinkInitialView;
}) {
  const signOutBrowser = useBrowserSignOut();
  // Use the prefetched view as-is during render so the server and the initial
  // client render agree even when the link expires while hydrating. The effect
  // below resolves expiry after hydration.
  const [view, setView] = useState<ViewState>(() => initialView ?? { kind: 'loading' });
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [codeCapReached, setCodeCapReached] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(initialError ?? null);
  const [terminalError, setTerminalError] = useState<TerminalError | null>(
    isTerminalError(initialError) ? initialError : null
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [retryableError, setRetryableError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [isCodeDialogOpen, setIsCodeDialogOpen] = useState(false);
  const [codeChallenge, setCodeChallenge] = useState<SignInMethodChallenge | null>(null);

  const load = useCallback(async () => {
    setView({ kind: 'loading' });
    try {
      const response = await fetch('/api/auth/pending-link');
      if (response.status === 404) {
        setView({ kind: 'expired' });
        return;
      }
      if (!response.ok) {
        setView({ kind: 'load-error' });
        return;
      }
      const parsed = PendingLinkClientSummarySchema.safeParse(await response.json());
      if (!parsed.success || new Date(parsed.data.expiresAt).getTime() <= Date.now()) {
        setView(parsed.success ? { kind: 'expired' } : { kind: 'load-error' });
        return;
      }
      setView({ kind: 'ready', summary: parsed.data });
    } catch {
      setView({ kind: 'load-error' });
    }
  }, []);

  useEffect(() => {
    if (initialView === undefined) {
      void load();
      return;
    }
    setView(resolveInitialView(initialView));
  }, [initialView, load]);

  const sendCode = useCallback(async () => {
    setBusy(true);
    setRetryableError(null);
    try {
      const response = await fetch('/api/auth/pending-link/email-code', { method: 'POST' });
      if (response.ok) {
        setCodeSent(true);
        setNotice('A code was sent to your account email address.');
        return;
      }
      const parsed = PendingLinkErrorResponseSchema.safeParse(
        await response.json().catch(() => null)
      );
      const error = parsed.success ? parsed.data.error : 'UNKNOWN';
      if (error === expired) {
        setView({ kind: 'expired' });
      } else if (error === tooManyCodes) {
        setCodeCapReached(true);
        setRetryableError(pendingLinkErrorMessage(error));
      } else if (isTerminalError(error)) {
        setTerminalError(error);
      } else {
        setRetryableError(pendingLinkErrorMessage(error));
      }
    } catch {
      setRetryableError('The code could not be sent. Try again.');
    } finally {
      setBusy(false);
    }
  }, []);

  const verifyCode = useCallback(async () => {
    setBusy(true);
    setRetryableError(null);
    try {
      const response = await fetch('/api/auth/pending-link/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      if (response.ok) {
        const parsed = PendingLinkVerifyResponseSchema.safeParse(await response.json());
        if (!parsed.success) {
          setRetryableError('Sign-in could not be completed. Try again.');
          return;
        }
        window.location.assign(
          `/api/auth/uts/start?callbackPath=${encodeURIComponent(parsed.data.callbackUrl)}`
        );
        return;
      }
      const parsed = PendingLinkErrorResponseSchema.safeParse(
        await response.json().catch(() => null)
      );
      const error = parsed.success ? parsed.data.error : 'UNKNOWN';
      if (error === expired) {
        setView({ kind: 'expired' });
      } else if (error === codeNotRequested) {
        setCodeSent(false);
        setRetryableError(pendingLinkErrorMessage(error));
      } else if (error === invalidCode) {
        const left = parsed.success ? parsed.data.attemptsLeft : undefined;
        setRetryableError(
          left !== undefined
            ? `That code is not correct. ${left} attempt${left === 1 ? '' : 's'} left.`
            : pendingLinkErrorMessage(error)
        );
      } else if (error === tooManyAttempts) {
        setRetryableError(pendingLinkErrorMessage(error));
        setCodeSent(false);
      } else if (isTerminalError(error)) {
        setTerminalError(error);
      } else if (error === wrongAccount) {
        setBannerError(error);
      } else {
        setRetryableError(pendingLinkErrorMessage(error));
      }
    } catch {
      setRetryableError('The code could not be verified. Try again.');
    } finally {
      setBusy(false);
    }
  }, [code]);

  /** Shows a refused completion that the code dialog does not explain. */
  const showCompleteError = useCallback((error: string) => {
    if (error === expired) {
      setView({ kind: 'expired' });
    } else if (isTerminalError(error)) {
      setTerminalError(error);
    } else if (error === wrongAccount || error === sessionRequired) {
      setBannerError(error);
    } else {
      setRetryableError(pendingLinkErrorMessage(error));
    }
  }, []);

  /**
   * Asks the server to attach the identity. Navigates on success and returns
   * null; otherwise returns the error code.
   */
  const postComplete = useCallback(
    async (proof?: { code: string; challengeId: string }): Promise<string | null> => {
      const response = await fetch(
        COMPLETE_URL,
        proof
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(proof),
            }
          : { method: 'POST' }
      );
      if (response.ok) {
        const parsed = PendingLinkCompleteResponseSchema.safeParse(
          await response.json().catch(() => null)
        );
        if (!parsed.success) return linkingFailed;
        window.location.assign(parsed.data.redirectTo);
        return null;
      }
      // The server could not check the session; it kept the link and its cookie for a retry.
      if (response.status === 503) return sessionUnavailable;
      const parsed = PendingLinkErrorResponseSchema.safeParse(
        await response.json().catch(() => null)
      );
      return parsed.success ? parsed.data.error : 'UNKNOWN';
    },
    []
  );

  const confirmComplete = useCallback(async () => {
    setBusy(true);
    setRetryableError(null);
    try {
      const error = await postComplete();
      if (error) showCompleteError(error);
    } catch {
      setRetryableError(pendingLinkErrorMessage(linkingFailed));
    } finally {
      setBusy(false);
    }
  }, [postComplete, showCompleteError]);

  // An existing-account link is confirmed with the code emailed to the
  // account, like a link from Connected accounts. A refusal of the code goes
  // back to the dialog, which shows it there or hands it to `onError`. A failure
  // that did not refuse the code (a dropped request, an unchecked session) keeps
  // the dialog open with the code intact, so the person can confirm again.
  const completeWithCode = useCallback(
    async (code: string, challengeId: string) => {
      setRetryableError(null);
      let error: string | null;
      try {
        error = await postComplete({ code, challengeId });
      } catch {
        throw new SignInMethodCodeStepError(
          'The change could not be confirmed. Check your connection and try again.'
        );
      }
      if (!error) return;
      if (error === sessionUnavailable) {
        throw new SignInMethodCodeStepError(pendingLinkErrorMessage(error));
      }
      if (isSignInMethodChangeRefusalCode(error)) throw new SignInMethodChangeRefusedError(error);
      showCompleteError(error);
    },
    [postComplete, showCompleteError]
  );

  const showCodeStepPageError = useCallback((pageError: string) => {
    if (pageError === SIGN_IN_METHOD_REAUTH_REQUIRED_ERROR) {
      setBannerError(pageError);
      return;
    }
    setRetryableError(
      signInMethodChangeErrorMessage(pageError) ?? pendingLinkErrorMessage(pageError)
    );
  }, []);

  if (view.kind === 'loading') {
    return (
      <p className="text-muted-foreground text-sm" role="status">
        Loading...
      </p>
    );
  }

  if (view.kind === 'expired') {
    return (
      <div className="w-full max-w-sm text-center">
        <h1 className="text-foreground mb-4 text-2xl font-semibold">This request has expired</h1>
        <p className="text-muted-foreground mb-8 text-sm">
          The request to add a sign-in method is no longer valid. Start again from sign-in.
        </p>
        <Link
          href="/users/sign_in"
          className="bg-primary text-primary-foreground hover:bg-primary-hover focus-visible:ring-ring inline-block rounded-md px-4 py-2 text-sm font-medium focus-visible:ring-2 focus-visible:outline-none pointer-coarse:min-h-11 pointer-coarse:content-center"
        >
          Start again
        </Link>
      </div>
    );
  }

  if (view.kind === 'load-error') {
    return (
      <div className="w-full max-w-sm text-center">
        <h1 className="text-foreground mb-4 text-2xl font-semibold">Something went wrong</h1>
        <p className="text-muted-foreground mb-8 text-sm">
          The request could not be loaded. Try again.
        </p>
        <button
          type="button"
          onClick={() => void load()}
          className="bg-primary text-primary-foreground hover:bg-primary-hover focus-visible:ring-ring rounded-md px-4 py-2 text-sm font-medium focus-visible:ring-2 focus-visible:outline-none pointer-coarse:min-h-11"
        >
          Try again
        </button>
      </div>
    );
  }

  if (terminalError) {
    return (
      <div className="w-full max-w-sm text-center">
        <h1 className="text-foreground mb-4 text-2xl font-semibold">This method cannot be added</h1>
        <p role="alert" className="mb-8 rounded-md bg-red-950 p-4 text-sm text-red-300">
          {pendingLinkErrorMessage(terminalError)}
        </p>
        <div className="flex flex-col gap-3">
          <Link
            href="/connected-accounts"
            className="bg-primary text-primary-foreground hover:bg-primary-hover focus-visible:ring-ring inline-block rounded-md px-4 py-2 text-sm font-medium focus-visible:ring-2 focus-visible:outline-none pointer-coarse:min-h-11 pointer-coarse:content-center"
          >
            Back to Connected accounts
          </Link>
          <Link
            href="/users/sign_in"
            className="text-muted-foreground text-sm underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center pointer-coarse:justify-center"
          >
            Back to sign in
          </Link>
        </div>
      </div>
    );
  }

  const { summary } = view;
  const providerName = getProviderById(summary.provider).name;
  const identityLabel = summary.displayName || summary.email;
  const hasSignInMethod =
    !summary.proven || summary.methods.some(method => method !== 'email' || !summary.emailCode);
  const wrongAccountBanner = bannerError === wrongAccount && (
    <div role="alert" className="mb-6 rounded-md bg-red-950 p-4 text-sm text-red-300">
      <p className="mb-3">
        {summary.proven
          ? `You signed in with a different account. Sign out, then sign in with the account that uses ${summary.accountEmail}.`
          : 'You signed in with a different account. Sign out, then sign in with the account this request belongs to.'}
      </p>
      <button
        type="button"
        onClick={() => void signOutBrowser({ callbackUrl: '/users/pending-link' })}
        className="underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center"
      >
        Sign out and retry
      </button>
    </div>
  );
  const sessionRequiredBanner = bannerError === sessionRequired && (
    <div role="alert" className="mb-6 rounded-md bg-red-950 p-4 text-sm text-red-300">
      <p className="mb-3">{pendingLinkErrorMessage(sessionRequired)}</p>
      <a
        href={SIGN_IN_TO_COMPLETE_URL}
        className="underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center"
      >
        Go to sign in
      </a>
    </div>
  );
  const reauthBanner = bannerError === SIGN_IN_METHOD_REAUTH_REQUIRED_ERROR && (
    <div role="alert" className="mb-6 rounded-md bg-red-950 p-4 text-sm text-red-300">
      <p className="mb-3">{SIGN_IN_METHOD_CHANGE_ERROR_MESSAGES[bannerError]}</p>
      <button
        type="button"
        onClick={() => void signOutBrowser({ callbackUrl: '/users/pending-link' })}
        className="underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center"
      >
        Sign out and sign in again
      </button>
    </div>
  );
  const needsEmailedCode = summary.kind === 'existing_account';
  const chatGptNotice = summary.provider === 'openai' && (
    <p className="text-foreground mb-6 text-center text-sm">{CHATGPT_LINK_NOTICE}</p>
  );

  // The confirmation screen names the target account, so it renders only for a
  // proven summary. A confirm arrival without proof falls through to the
  // pre-proof view below.
  if (confirm && summary.proven) {
    return (
      <div className="w-full max-w-sm">
        <h1 className="text-foreground mb-4 text-center text-2xl font-semibold">
          Add {providerName} to your account
        </h1>
        <p className="text-muted-foreground mb-8 text-center text-sm">
          Add {providerName} ({identityLabel}) to {summary.accountEmail}?
          {needsEmailedCode && ` We will email a code to ${summary.accountEmail} to confirm.`}
        </p>
        {chatGptNotice}
        {wrongAccountBanner}
        {sessionRequiredBanner}
        {reauthBanner}
        {retryableError && (
          <p role="alert" className="mb-6 rounded-md bg-red-950 p-4 text-sm text-red-300">
            {retryableError}
          </p>
        )}
        <div className="flex flex-col gap-3">
          <SignInButton
            onClick={() => {
              if (!needsEmailedCode) {
                void confirmComplete();
                return;
              }
              setRetryableError(null);
              setBannerError(null);
              setIsCodeDialogOpen(true);
            }}
            disabled={busy}
          >
            Add {providerName}
          </SignInButton>
          <Link
            href={summary.kind === 'explicit_link' ? '/connected-accounts' : '/users/pending-link'}
            className="text-muted-foreground text-center text-sm underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center pointer-coarse:justify-center"
          >
            Not now
          </Link>
        </div>
        {needsEmailedCode && (
          <SignInMethodCodeDialog
            open={isCodeDialogOpen}
            change="link"
            provider={summary.provider}
            challenge={codeChallenge}
            onChallengeChange={setCodeChallenge}
            onOpenChange={setIsCodeDialogOpen}
            onError={showCodeStepPageError}
            onVerified={completeWithCode}
          />
        )}
      </div>
    );
  }

  return (
    <div className="w-full max-w-sm">
      <h1 className="text-foreground mb-4 text-center text-2xl font-semibold">
        Add {providerName} to your account
      </h1>
      <p className="text-muted-foreground mb-8 text-center text-sm">
        {!summary.proven
          ? 'An account already uses this email address. Prove the account is yours to finish linking.'
          : summary.kind === 'explicit_link'
            ? `Finish adding ${providerName} (${identityLabel}) as a sign-in method for ${summary.accountEmail}.`
            : `An account already uses ${summary.accountEmail}. Prove the account is yours and ${providerName} is added as a sign-in method.`}
      </p>
      {chatGptNotice}

      {wrongAccountBanner}
      {sessionRequiredBanner}
      {bannerError &&
        bannerError !== wrongAccount &&
        bannerError !== sessionRequired &&
        bannerError !== expired &&
        !isTerminalError(bannerError) && (
          <p role="alert" className="mb-6 rounded-md bg-red-950 p-4 text-sm text-red-300">
            {pendingLinkErrorMessage(bannerError)}
          </p>
        )}
      {notice && (
        <p className="mb-6 rounded-md bg-emerald-950 p-4 text-sm text-emerald-300" role="status">
          {notice}
        </p>
      )}
      {retryableError && (
        <p role="alert" className="mb-6 rounded-md bg-red-950 p-4 text-sm text-red-300">
          {retryableError}
        </p>
      )}

      {summary.emailCode && (
        <div className="mb-8 space-y-3">
          {!codeSent ? (
            !codeCapReached && (
              <SignInButton onClick={() => void sendCode()} disabled={busy}>
                Email me a code
              </SignInButton>
            )
          ) : (
            <>
              <label className="text-foreground block text-sm font-medium" htmlFor="pending-code">
                Enter the {EMAIL_VERIFICATION_CODE_LENGTH}-digit code
              </label>
              <input
                id="pending-code"
                value={code}
                onChange={event =>
                  setCode(
                    event.target.value.replace(/\D/g, '').slice(0, EMAIL_VERIFICATION_CODE_LENGTH)
                  )
                }
                inputMode="numeric"
                autoComplete="one-time-code"
                className="bg-card text-foreground border-border focus-visible:ring-ring h-10 w-full rounded-md border px-3 text-center tracking-widest focus-visible:ring-2 focus-visible:outline-none pointer-coarse:min-h-11"
              />
              <SignInButton
                onClick={() => void verifyCode()}
                disabled={busy || code.length !== EMAIL_VERIFICATION_CODE_LENGTH}
              >
                Verify and add {providerName}
              </SignInButton>
              {!codeCapReached && (
                <button
                  type="button"
                  onClick={() => void sendCode()}
                  disabled={busy}
                  className="text-muted-foreground mx-auto block text-sm underline pointer-coarse:min-h-11"
                >
                  Send a new code
                </button>
              )}
            </>
          )}
        </div>
      )}

      {hasSignInMethod && (
        <a
          href={SIGN_IN_TO_COMPLETE_URL}
          className="bg-primary text-primary-foreground hover:bg-primary-hover focus-visible:ring-ring inline-block w-full rounded-md px-4 py-2 text-center text-sm font-medium focus-visible:ring-2 focus-visible:outline-none pointer-coarse:min-h-11 pointer-coarse:content-center"
        >
          Sign in with an existing method
        </a>
      )}

      {summary.proven && !summary.emailCode && summary.methods.length === 0 && (
        <p role="alert" className="rounded-md bg-red-950 p-4 text-sm text-red-300">
          No sign-in method is available to prove this account. Contact support for help.
        </p>
      )}
    </div>
  );
}
