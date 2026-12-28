'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { browserSupportsWebAuthn, startAuthentication } from '@simplewebauthn/browser';
import type { AuthenticationResponseJSON } from '@simplewebauthn/browser';
import { signIn } from 'next-auth/react';
import { z } from 'zod';

import getSignInCallbackUrl from '@/lib/getSignInCallbackUrl';
import { PASSKEY_STEP_UP_ERROR_CODES } from '@kilocode/web-shared/lib/auth/passkey-step-up-error-codes';
import { PasskeyOptionsResponseSchema } from '@/components/admin/step-up/step-up-ceremony';
import {
  PASSKEY_BROWSER_SESSION_CURRENT,
  PASSKEY_BROWSER_SESSION_STATUS,
  PASSKEY_BROWSER_SESSION_READY,
  PASSKEY_BROWSER_SESSION_SIGNED_IN,
  PASSKEY_WEB_SIGN_IN_HEADER,
  type PasskeyBrowserSessionError,
} from '@/lib/auth/passkey-browser-session';

/** The one route that mints options and verifies the assertion, both server-side. */
const AUTHENTICATE_ROUTE = '/api/auth/passkey/authenticate';

/**
 * Why a passkey sign-in attempt did not produce a session.
 *
 * - `cancelled`: the ceremony did not finish (the user dismissed the sheet, the
 *   browser timed out, or a request never reached the server). The same button
 *   is a working retry.
 * - `expired`: the server refused the assertion for a reason a fresh ceremony
 *   resolves — the challenge expired, was already used, or did not match — or
 *   the verify response was not one this client recognizes. Retrying mints a
 *   new challenge, so the same button keeps working.
 * - `no_passkey`: the server refused the assertion because no passkey for this
 *   relying party belongs to the credential the authenticator offered. Retrying
 *   the same device cannot help; the other sign-in methods are the way out.
 * - `failed`: the assertion named a known passkey and the signature did not
 *   verify against it. Retrying the same passkey cannot help either.
 *
 * A retryable failure must never be reported as a non-retryable one, and the
 * other way round: `cancelled` and `expired` keep the button available for
 * another try, `no_passkey` and `failed` do not.
 */
export type PasskeySignInFailure =
  | 'cancelled'
  | 'expired'
  | 'no_passkey'
  | 'failed'
  | PasskeyBrowserSessionError;

export class PasskeySignInError extends Error {
  readonly failure: PasskeySignInFailure;

  constructor(failure: PasskeySignInFailure) {
    super(failure);
    this.name = 'PasskeySignInError';
    this.failure = failure;
  }
}

const PasskeyRefusalSchema = z.object({ error: z.string() });
const BrowserSessionRefusalSchema = z.object({
  error: z.enum([
    'different_browser_account',
    'browser_session_ended',
    'browser_session_refused',
    'browser_session_unavailable',
  ] as const satisfies readonly PasskeyBrowserSessionError[]),
});
const VerifiedPasskeySchema = z.object({
  ticket: z.string().optional(),
  outcome: z.string().optional(),
  receipt: z.string().optional(),
});
const ContinuedPasskeySchema = z.object({ outcome: z.string() });

/**
 * The browser-session refusal a Web passkey route answered, when its code and status agree. Both
 * the options and the verify step answer one, so a browser whose session ended stops before the
 * sheet opens without a separate binding check.
 */
function browserSessionRefusal(
  web: boolean,
  response: Response,
  body: unknown
): PasskeyBrowserSessionError | null {
  if (!web) return null;
  const parsed = BrowserSessionRefusalSchema.safeParse(body);
  if (!parsed.success) return null;
  return response.status === PASSKEY_BROWSER_SESSION_STATUS[parsed.data.error]
    ? parsed.data.error
    : null;
}

async function requestAuthenticationOptions(web: boolean) {
  const response = await fetch(AUTHENTICATE_ROUTE, {
    method: 'POST',
    headers: web
      ? { 'Content-Type': 'application/json', [PASSKEY_WEB_SIGN_IN_HEADER]: '1' }
      : { 'Content-Type': 'application/json' },
    ...(web ? { mode: 'same-origin', redirect: 'error' } : {}),
    body: JSON.stringify({ action: 'options' }),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const refusal = browserSessionRefusal(web, response, body);
    if (refusal !== null) throw new PasskeySignInError(refusal);
    // Minting options needs no user interaction, so any other refusal here (network,
    // 5xx) is retryable: the browser sheet never opened.
    throw new PasskeySignInError('cancelled');
  }

  const parsed = PasskeyOptionsResponseSchema.safeParse(body);
  if (!parsed.success) throw new PasskeySignInError('cancelled');
  return parsed.data;
}

/**
 * Run one usernameless passkey sign-in: ask the server for options, let the
 * browser's credential API produce the assertion, hand the assertion back for
 * server-side verification. If that browser is already signed in to the account,
 * return the outcome without calling NextAuth. Otherwise exchange a returned
 * ticket with `signIn('passkey', …)`, landing on the given `callbackUrl`.
 *
 * Exported without React state so the sequence, and every refusal it can map,
 * is unit-testable outside a browser.
 */
export async function runPasskeySignIn(
  callbackUrl: string,
  checkBrowserSession = false
): Promise<{ receipt: string } | undefined> {
  try {
    const { challengeId, options } = await requestAuthenticationOptions(checkBrowserSession);

    let assertion: AuthenticationResponseJSON;
    try {
      assertion = await startAuthentication({ optionsJSON: options });
    } catch {
      // The browser raises the same `NotAllowedError` for a dismissed sheet, a
      // timeout, and a device that holds no passkey for this relying party, so
      // the client cannot separate those cases. They all leave the button
      // usable, which is why they share the retryable message.
      throw new PasskeySignInError('cancelled');
    }

    const verifyResponse = await fetch(AUTHENTICATE_ROUTE, {
      method: 'POST',
      headers: checkBrowserSession
        ? { 'Content-Type': 'application/json', [PASSKEY_WEB_SIGN_IN_HEADER]: '1' }
        : { 'Content-Type': 'application/json' },
      ...(checkBrowserSession ? { mode: 'same-origin', redirect: 'error' } : {}),
      body: JSON.stringify({ action: 'verify', challengeId, response: assertion }),
    });

    const verifyBody: unknown = await verifyResponse.json().catch(() => null);
    if (!verifyResponse.ok) {
      const browserRefusal = browserSessionRefusal(checkBrowserSession, verifyResponse, verifyBody);
      if (browserRefusal !== null) throw new PasskeySignInError(browserRefusal);
      const refusal = PasskeyRefusalSchema.safeParse(verifyBody);
      const failure = refusal.success ? refusal.data.error : null;
      // The assertion named a credential the relying party has no passkey for:
      // this device cannot sign in, however many times it is tapped.
      if (failure === PASSKEY_STEP_UP_ERROR_CODES.unknownCredential) {
        throw new PasskeySignInError('no_passkey');
      }
      // A known passkey whose signature did not verify cannot be retried into a
      // success on the same device.
      if (failure === PASSKEY_STEP_UP_ERROR_CODES.verificationFailed) {
        throw new PasskeySignInError('failed');
      }
      // Everything else — an expired, replayed or mismatched challenge, and any
      // refusal this client does not recognize — is resolved by a fresh
      // ceremony, so the same button stays a working retry.
      throw new PasskeySignInError('expired');
    }

    const verified = VerifiedPasskeySchema.safeParse(verifyBody);
    if (!verified.success) throw new PasskeySignInError('expired');
    const { ticket, outcome, receipt } = verified.data;
    if (
      checkBrowserSession &&
      (outcome === PASSKEY_BROWSER_SESSION_CURRENT || outcome === PASSKEY_BROWSER_SESSION_READY)
    ) {
      if (
        verifyResponse.status !== 200 ||
        ticket !== undefined ||
        typeof receipt !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/.test(receipt)
      ) {
        throw new PasskeySignInError('expired');
      }
      if (outcome === PASSKEY_BROWSER_SESSION_READY) {
        const completed = await continueWebPasskey(receipt, callbackUrl);
        if (completed !== PASSKEY_BROWSER_SESSION_SIGNED_IN)
          throw new PasskeySignInError('expired');
        const destination = URL.parse(callbackUrl, window.location.origin);
        window.location.assign(
          destination?.origin === window.location.origin ? destination.href : '/users/after-sign-in'
        );
        return undefined;
      }
      return { receipt };
    }
    if (checkBrowserSession || typeof ticket !== 'string') {
      // A 2xx without a ticket refused nothing about the credential, so a new
      // attempt can still succeed.
      throw new PasskeySignInError('expired');
    }

    await signIn('passkey', { ticket, callbackUrl });
    return undefined;
  } catch (error) {
    if (error instanceof PasskeySignInError) {
      throw error;
    }
    // A transport failure while verifying is as retryable as one while asking
    // for options.
    throw new PasskeySignInError('cancelled');
  }
}

async function continueWebPasskey(
  receipt: string,
  callbackUrl?: string
): Promise<string | undefined> {
  const response = await fetch(AUTHENTICATE_ROUTE, {
    method: 'POST',
    mode: 'same-origin',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', [PASSKEY_WEB_SIGN_IN_HEADER]: '1' },
    body: JSON.stringify({ action: 'continue', receipt, callbackUrl }),
  });
  if (!response.ok) return undefined;
  const parsed = ContinuedPasskeySchema.safeParse(await response.json().catch(() => null));
  return parsed.success ? parsed.data.outcome : undefined;
}

export type UsePasskeySignInOptions = {
  /** Where the other providers land after sign-in. Defaults to the standard flow. */
  callbackUrl?: string;
  checkBrowserSession?: boolean;
};

export type UsePasskeySignInResult = {
  /**
   * Whether the browser exposes the credential API. `null` before the client
   * has read the global — the server render and the first client render cannot
   * know it — `false` when `window.PublicKeyCredential` is absent, `true` when
   * it is present. A consumer must reserve the same space in all three states
   * so resolving support never moves the content around it.
   */
  isSupported: boolean | null;
  isPending: boolean;
  failure: PasskeySignInFailure | null;
  alreadyCurrent: boolean;
  signInWithPasskey: () => Promise<void>;
  continueWithPasskey: () => Promise<boolean>;
};

type PasskeyAttempt =
  | { status: 'idle' }
  | { status: 'pending' }
  | { status: 'failed'; failure: PasskeySignInFailure }
  | { status: 'already-current'; receipt: string };

export function usePasskeySignIn({
  callbackUrl,
  checkBrowserSession,
}: UsePasskeySignInOptions = {}): UsePasskeySignInResult {
  // The credential API is a browser global, so this starts unknown (`null`) and
  // is only ever `true`/`false` after the client has read the global. The
  // consumer shows a same-height placeholder while it is unknown, so
  // server-rendered HTML never contains a dead passkey control and resolving
  // support never shifts the providers below it.
  const [isSupported, setIsSupported] = useState<boolean | null>(null);
  const [attempt, setAttempt] = useState<PasskeyAttempt>({ status: 'idle' });
  const isPending = attempt.status === 'pending';
  const isMountedRef = useRef(true);
  const isVerifyingRef = useRef(false);
  const isContinuingRef = useRef(false);

  useEffect(() => {
    isMountedRef.current = true;
    setIsSupported(browserSupportsWebAuthn());
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const signInWithPasskey = useCallback(async () => {
    if (isPending || (checkBrowserSession && isVerifyingRef.current)) return;
    if (checkBrowserSession) isVerifyingRef.current = true;
    setAttempt({ status: 'pending' });
    try {
      const outcome = await runPasskeySignIn(
        callbackUrl ?? getSignInCallbackUrl(),
        checkBrowserSession
      );
      if (outcome !== undefined && isMountedRef.current) {
        setAttempt({ status: 'already-current', receipt: outcome.receipt });
      }
      // Ticket redemption navigates away and stays pending until it does.
    } catch (error) {
      isVerifyingRef.current = false;
      if (!isMountedRef.current) return;
      setAttempt({
        status: 'failed',
        failure: error instanceof PasskeySignInError ? error.failure : 'cancelled',
      });
    }
  }, [callbackUrl, checkBrowserSession, isPending]);

  const continueWithPasskey = useCallback(async () => {
    if (attempt.status !== 'already-current' || isContinuingRef.current) return false;
    isContinuingRef.current = true;
    try {
      if ((await continueWebPasskey(attempt.receipt)) === PASSKEY_BROWSER_SESSION_CURRENT) {
        return isMountedRef.current;
      }
    } catch {
      // The old receipt is not reused after an unconfirmed continuation.
    } finally {
      isContinuingRef.current = false;
    }
    isVerifyingRef.current = false;
    if (isMountedRef.current) setAttempt({ status: 'failed', failure: 'expired' });
    return false;
  }, [attempt]);

  return {
    isSupported,
    isPending,
    failure: attempt.status === 'failed' ? attempt.failure : null,
    alreadyCurrent: attempt.status === 'already-current',
    signInWithPasskey,
    continueWithPasskey,
  };
}
