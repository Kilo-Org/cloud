'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { signIn } from 'next-auth/react';
import { useBrowserSignOut } from '@/lib/auth/browser-sign-out';
import * as z from 'zod';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import { PENDING_LINK_FAILURES } from '@kilocode/app-shared/auth';
import { AUTH_REFUSAL_CODES } from '@/lib/auth/refusal-codes';
import { AuthProviderIdSchema, getProviderById } from '@/lib/auth/provider-metadata';
import { SignInButton } from '@/components/auth/SigninButton';
import { PasskeySignInButton } from '@/components/auth/sign-in/PasskeySignInButton';
import { TurnstileView } from '@/components/auth/sign-in/TurnstileView';
import {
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

const COMPLETE_URL = '/api/auth/pending-link/complete';
/** A sign-in that returns to the completion route, which then confirms the pending link. */
const SIGN_IN_TO_COMPLETE_URL = `/users/sign_in?callbackPath=${encodeURIComponent(COMPLETE_URL)}`;
/** The page code for a session the server could not check: the link is kept for a retry. */
const SESSION_UNAVAILABLE = 'SESSION_UNAVAILABLE';

const summaryBaseShape = {
  provider: AuthProviderIdSchema,
  email: z.string(),
  displayName: z.string().nullable(),
  kind: z.enum(['existing_account', 'explicit_link']),
  emailCode: z.boolean(),
  expiresAt: z.string(),
};

// Pre-proof summaries carry no accountEmail/methods: the server sends them
// only to a session that already proved it is the target account.
const summarySchema = z.discriminatedUnion('proven', [
  z.object({ proven: z.literal(false), ...summaryBaseShape }),
  z.object({
    proven: z.literal(true),
    ...summaryBaseShape,
    accountEmail: z.string(),
    methods: z.array(AuthProviderIdSchema),
  }),
]);

const verifyResponseSchema = z.object({
  token: z.string(),
  callbackUrl: z.string(),
});

const completeResponseSchema = z.object({
  redirectTo: z.string(),
});

const { accountAlreadyLinked, providerAlreadyLinked } = PENDING_LINK_FAILURES;
const TERMINAL_ERRORS = [accountAlreadyLinked, providerAlreadyLinked] as const;
type TerminalError = (typeof TERMINAL_ERRORS)[number];

function isTerminalError(error: string | undefined): error is TerminalError {
  return TERMINAL_ERRORS.some(code => code === error);
}

/** The message shown for each error code the pending-link routes return. */
export function pendingLinkErrorMessage(error: string): string {
  switch (error) {
    case 'SESSION_REQUIRED':
      return 'Sign in first, then come back to finish adding this method.';
    case SESSION_UNAVAILABLE:
      return 'Your sign-in could not be checked. Nothing changed and this request is kept. Try again.';
    case PENDING_LINK_FAILURES.wrongAccount:
      return 'You signed in with a different account.';
    case PENDING_LINK_FAILURES.linkingFailed:
      return 'The sign-in method could not be added. Try again.';
    case accountAlreadyLinked:
      return 'This account is already linked to another user.';
    case providerAlreadyLinked:
      return 'This account already has this type of sign-in method linked.';
    case PENDING_LINK_FAILURES.expired:
      return 'This request has expired. Start again from sign-in.';
    case 'CODE_NOT_REQUESTED':
      return 'Request a code first, then enter it here.';
    case 'CODE_IN_PROGRESS':
      return 'This code is being verified. Wait a moment and try again.';
    case 'INVALID_CODE':
      return 'That code is not correct. Try again.';
    case 'TOO_MANY_ATTEMPTS':
      return 'Too many incorrect codes. Request a new code.';
    case 'TOO_MANY_CODES':
      return 'No more codes can be sent for this request. Sign in with an existing method, or start again.';
    case AUTH_REFUSAL_CODES.rateLimited:
      return 'Too many codes requested. Wait a few minutes and try again.';
    case 'EMAIL_CODE_NOT_ALLOWED':
      return 'A code cannot be sent for this account. Sign in with an existing method.';
    case 'EMAIL_DELIVERY_FAILED':
      return 'The code could not be sent. Try again.';
    case 'BLOCKED':
      return 'This account cannot sign in.';
    case 'INVALID_ORIGIN':
      return 'This confirmation could not be verified. Try again from this page.';
    default:
      return 'Something went wrong. Try again.';
  }
}

const errorResponseSchema = z.object({
  error: z.string(),
  message: z.string().optional(),
  attemptsLeft: z.number().optional(),
});

type Summary = z.infer<typeof summarySchema>;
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
  const [pendingProvider, setPendingProvider] = useState<AuthProviderId | null>(null);
  const [turnstileAttemptId, setTurnstileAttemptId] = useState(0);
  // The one Turnstile attempt that may still act. Back and Retry move it on, so a widget or a
  // verification that answers late cannot start a sign-in the person already left.
  const activeTurnstileAttempt = useRef(0);
  const [turnstileError, setTurnstileError] = useState(false);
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
      const parsed = summarySchema.safeParse(await response.json());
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

  useEffect(() => {
    return () => {
      activeTurnstileAttempt.current += 1;
    };
  }, []);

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
      const parsed = errorResponseSchema.safeParse(await response.json().catch(() => null));
      const error = parsed.success ? parsed.data.error : 'UNKNOWN';
      if (error === PENDING_LINK_FAILURES.expired) {
        setView({ kind: 'expired' });
      } else if (error === 'TOO_MANY_CODES') {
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
        const parsed = verifyResponseSchema.safeParse(await response.json());
        if (!parsed.success) {
          setRetryableError('Sign-in could not be completed. Try again.');
          return;
        }
        await signIn('email', {
          token: parsed.data.token,
          callbackUrl: parsed.data.callbackUrl,
          redirect: true,
        });
        return;
      }
      const parsed = errorResponseSchema.safeParse(await response.json().catch(() => null));
      const error = parsed.success ? parsed.data.error : 'UNKNOWN';
      if (error === PENDING_LINK_FAILURES.expired) {
        setView({ kind: 'expired' });
      } else if (error === 'CODE_NOT_REQUESTED') {
        setCodeSent(false);
        setRetryableError(pendingLinkErrorMessage(error));
      } else if (error === 'INVALID_CODE') {
        const left = parsed.success ? parsed.data.attemptsLeft : undefined;
        setRetryableError(
          left !== undefined
            ? `That code is not correct. ${left} attempt${left === 1 ? '' : 's'} left.`
            : pendingLinkErrorMessage(error)
        );
      } else if (error === 'TOO_MANY_ATTEMPTS') {
        setRetryableError(pendingLinkErrorMessage(error));
        setCodeSent(false);
      } else if (isTerminalError(error)) {
        setTerminalError(error);
      } else if (error === PENDING_LINK_FAILURES.wrongAccount) {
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
    if (error === PENDING_LINK_FAILURES.expired) {
      setView({ kind: 'expired' });
    } else if (isTerminalError(error)) {
      setTerminalError(error);
    } else if (error === PENDING_LINK_FAILURES.wrongAccount || error === 'SESSION_REQUIRED') {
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
        const parsed = completeResponseSchema.safeParse(await response.json().catch(() => null));
        if (!parsed.success) return PENDING_LINK_FAILURES.linkingFailed;
        window.location.assign(parsed.data.redirectTo);
        return null;
      }
      // The server could not check the session; it kept the link and its cookie for a retry.
      if (response.status === 503) return SESSION_UNAVAILABLE;
      const parsed = errorResponseSchema.safeParse(await response.json().catch(() => null));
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
      setRetryableError(pendingLinkErrorMessage(PENDING_LINK_FAILURES.linkingFailed));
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
      if (error === SESSION_UNAVAILABLE) {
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

  /** Starts a fresh Turnstile attempt; every earlier one becomes stale. */
  const startTurnstileAttempt = useCallback(() => {
    activeTurnstileAttempt.current += 1;
    setTurnstileAttemptId(activeTurnstileAttempt.current);
    setTurnstileError(false);
  }, []);

  const handleTurnstileSuccess = useCallback(
    async (token: string, attemptId: number) => {
      const provider = pendingProvider;
      const isActive = () => attemptId === activeTurnstileAttempt.current;
      if (!provider || !isActive()) return;
      setBusy(true);
      try {
        const verifyResponse = await fetch('/api/auth/verify-turnstile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token }),
        });
        const verifyResult = z
          .object({ success: z.boolean() })
          .safeParse(await verifyResponse.json().catch(() => null));
        if (!isActive()) return;
        if (!verifyResponse.ok || !verifyResult.success || !verifyResult.data.success) {
          setTurnstileError(true);
          return;
        }
        await signIn(provider, { callbackUrl: COMPLETE_URL });
      } catch {
        if (isActive()) setTurnstileError(true);
      } finally {
        if (isActive()) setBusy(false);
      }
    },
    [pendingProvider]
  );

  if (pendingProvider) {
    return (
      <TurnstileView
        turnstileError={turnstileError}
        isVerifying={busy}
        attemptId={turnstileAttemptId}
        onSuccess={(token, attemptId) => void handleTurnstileSuccess(token, attemptId)}
        onError={attemptId => {
          if (attemptId === activeTurnstileAttempt.current) setTurnstileError(true);
        }}
        onRetry={startTurnstileAttempt}
        pendingSignIn={pendingProvider}
        onBack={() => {
          // Leaving cancels the attempt: a verification still in flight cannot sign in.
          activeTurnstileAttempt.current += 1;
          setBusy(false);
          setTurnstileError(false);
          setPendingProvider(null);
        }}
        backButtonText="account linking"
      />
    );
  }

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
  const oauthMethods = summary.proven
    ? summary.methods.filter(
        method => method !== 'email' && method !== 'passkey' && method !== 'fake-login'
      )
    : [];
  const hasPasskey = summary.proven && summary.methods.includes('passkey');
  const hasPageOnlyMethod =
    summary.proven &&
    (summary.methods.includes('fake-login') ||
      (summary.methods.includes('email') && !summary.emailCode));

  const wrongAccountBanner = bannerError === PENDING_LINK_FAILURES.wrongAccount && (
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
  const sessionRequiredBanner = bannerError === 'SESSION_REQUIRED' && (
    <div role="alert" className="mb-6 rounded-md bg-red-950 p-4 text-sm text-red-300">
      <p className="mb-3">{pendingLinkErrorMessage('SESSION_REQUIRED')}</p>
      <Link
        href={SIGN_IN_TO_COMPLETE_URL}
        className="underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center"
      >
        Go to sign in
      </Link>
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

      {wrongAccountBanner}
      {sessionRequiredBanner}
      {bannerError &&
        bannerError !== PENDING_LINK_FAILURES.wrongAccount &&
        bannerError !== 'SESSION_REQUIRED' &&
        bannerError !== PENDING_LINK_FAILURES.expired &&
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
                Enter the 6-digit code
              </label>
              <input
                id="pending-code"
                value={code}
                onChange={event => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
                inputMode="numeric"
                autoComplete="one-time-code"
                className="bg-card text-foreground border-border focus-visible:ring-ring h-10 w-full rounded-md border px-3 text-center tracking-widest focus-visible:ring-2 focus-visible:outline-none pointer-coarse:min-h-11"
              />
              <SignInButton onClick={() => void verifyCode()} disabled={busy || code.length !== 6}>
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

      {!summary.proven && (
        <div className="space-y-3">
          <Link
            href={SIGN_IN_TO_COMPLETE_URL}
            className="bg-primary text-primary-foreground hover:bg-primary-hover focus-visible:ring-ring inline-block w-full rounded-md px-4 py-2 text-center text-sm font-medium focus-visible:ring-2 focus-visible:outline-none pointer-coarse:min-h-11 pointer-coarse:content-center"
          >
            Sign in with an existing method
          </Link>
        </div>
      )}

      {summary.proven && (oauthMethods.length > 0 || hasPasskey || hasPageOnlyMethod) && (
        <div className="space-y-3">
          <p className="text-muted-foreground text-center text-sm">
            Or sign in with a method this account already has
          </p>
          {oauthMethods.map(method => {
            const metadata = getProviderById(method);
            return (
              <SignInButton
                key={method}
                onClick={() => {
                  startTurnstileAttempt();
                  setPendingProvider(method);
                }}
              >
                {metadata.icon}
                Continue with {metadata.name}
              </SignInButton>
            );
          })}
          {hasPasskey && <PasskeySignInButton callbackUrl={COMPLETE_URL} />}
          {hasPageOnlyMethod && (
            <Link
              href={SIGN_IN_TO_COMPLETE_URL}
              className="text-muted-foreground block text-center text-sm underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center"
            >
              Continue on the sign-in page
            </Link>
          )}
        </div>
      )}

      {summary.proven && !summary.emailCode && summary.methods.length === 0 && (
        <p role="alert" className="rounded-md bg-red-950 p-4 text-sm text-red-300">
          No sign-in method is available to prove this account. Contact support for help.
        </p>
      )}
    </div>
  );
}
