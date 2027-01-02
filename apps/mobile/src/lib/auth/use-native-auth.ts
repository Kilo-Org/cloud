/* eslint-disable max-lines -- the hook owns the Apple, Google, passkey, and email-OTP paths in one place so they share the busy guard and the error mapping */
import * as AppleAuthentication from 'expo-apple-authentication';
import { useCallback, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { toast } from 'sonner-native';
import { z } from 'zod';

import { i18n } from '@/i18n';
import { hasAttestationCapability } from '@/lib/auth/admission';
import { useAuth } from '@/lib/auth/auth-context';
import { signInWithNativeGoogle } from '@/lib/auth/google-signin-client';
import {
  type AuthErrorMessageKey,
  mapErrorKey,
  nativeRefusalKey,
  signupStepUpMessage,
} from '@/lib/auth/auth-error-messages';
import { type PendingLinkOffer } from '@/lib/auth/native-auth-contract';
import { type PendingLinkFailure } from '@/lib/auth/pending-link';
import {
  authenticateWithPasskey,
  classifyPasskeyError,
  passkeyFailureKey,
} from '@/lib/auth/passkey-client';
import { type SsoRecovery, useSsoRecovery } from '@/lib/auth/use-sso-recovery';
import {
  completeNativeSignIn,
  requestNativeChallenge,
  startNativeEmailSignIn,
} from '@/lib/auth/uts-native-signin';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { GOOGLE_IOS_CLIENT_ID, GOOGLE_WEB_CLIENT_ID } from '@/lib/config';

// Match the OTP route's syntax check and bound the mobile address length
// before delivery, keeping validation beside the email field.
const emailAddressSchema = z.email().max(254);

// The native sign-in a browser sign-in supersedes: one screen starts it, so the screen cancels it
// when the person switches to the browser instead.
let activeNativeController: AbortController | undefined = undefined;

/** Aborts the native sign-in in progress, if any (the browser handoff owns sign-in from then on). */
export function abortPendingNativeSignIn(): void {
  activeNativeController?.abort();
  activeNativeController = undefined;
}

export type BusyAction = 'apple' | 'google' | 'passkey' | 'otp-send' | 'otp-verify' | undefined;

/**
 * An inline refusal on the code step. `recovery: 'options'` marks a refusal whose copy names the
 * other sign-in methods, so the step offers that control beside the message.
 */
export type EmailCodeRefusal = {
  ok: false;
  message: string;
  /** The copy names the other sign-in methods, so the step offers that control. */
  recovery?: 'options';
  /**
   * Nothing a new code can do clears this refusal (an address the OTP route silently refused, or
   * codes stopped for it), so it outlives an edit and a resend. A wrong code clears on an edit.
   */
  deadEnd?: true;
};

/** Outcome of an email-code verification attempt: a token, or an inline refusal. */
export type EmailCodeVerifyResult = { ok: true } | EmailCodeRefusal;

type EmailErrorKey = 'login.pleaseEnterEmail' | AuthErrorMessageKey;

export type NativeAuthResult = {
  busy: BusyAction;
  emailErrorKey: EmailErrorKey | undefined;
  clearEmailError: () => void;
  googleConfigured: boolean;
  signInWithApple: () => Promise<void>;
  signInWithGoogle: () => Promise<void>;
  signInWithPasskey: () => Promise<void>;
  requestEmailCode: (email: string) => Promise<boolean>;
  verifyEmailCode: (email: string, code: string) => Promise<EmailCodeVerifyResult>;
  ssoRecovery: SsoRecovery | null;
  clearSsoRecovery: () => void;
  handleSsoError: (email: string, ssoOrganizationId: string | undefined) => void;
  pendingLinkFailure: PendingLinkFailure | undefined;
  clearPendingLinkFailure: () => void;
};

type PendingLinkBinding = {
  pendingLink: PendingLinkOffer | null;
  onPendingLinkOffer: (offer: PendingLinkOffer) => void;
  onPendingLinkResolved: () => void;
};

/** The platform's cancellation code, parsed from an unknown rejection at the boundary. */
const platformErrorSchema = z.looseObject({ code: z.string() });

function platformErrorCode(error: unknown): string | undefined {
  const parsed = platformErrorSchema.safeParse(error);
  return parsed.success ? parsed.data.code : undefined;
}

/** The message for a UTS native refusal, in the active language. */
function refusalMessage(error?: unknown): string {
  const key = error instanceof MobileUtsError ? nativeRefusalKey(error.code) : undefined;
  return i18n.t(key ?? 'login.couldNotCompleteSignIn');
}

/** No UTS account holds this identity: the browser sign-in page is where sign-up/link lives. */
function isLinkRequired(error: unknown): boolean {
  return error instanceof MobileUtsError && error.code === 'link_required';
}

/**
 * Apple, Google, email-code and passkey sign-in, all settled by the issuer's native endpoints
 * (`/signin/native/challenge`, `/signin/native/email/start`, `/signin/native/token`) so the app
 * receives a standard, attestable UTS grant. The browser sheet stays available for SSO.
 */
export function useNativeAuth(binding?: PendingLinkBinding): NativeAuthResult {
  const { signInWithUts, signInWithUtsSession } = useAuth();
  const [busy, setBusy] = useState<BusyAction>(undefined);
  const [emailErrorKey, setEmailErrorKey] = useState<EmailErrorKey | undefined>(undefined);
  const [linkFailure, setLinkFailure] = useState<PendingLinkFailure | undefined>(undefined);
  const busyRef = useRef<BusyAction>(undefined);
  const { ssoRecovery, clearSsoRecovery, handleSsoError } = useSsoRecovery();
  const pendingLink = binding?.pendingLink ?? null;

  const clearEmailError = useCallback(() => {
    setEmailErrorKey(undefined);
  }, []);

  const clearPendingLinkFailure = useCallback(() => {
    setLinkFailure(undefined);
  }, []);

  const startAction = useCallback(
    (action: Exclude<BusyAction, undefined>) => {
      if (busyRef.current) {
        return false;
      }
      busyRef.current = action;
      setBusy(action);
      clearEmailError();
      clearSsoRecovery();
      setLinkFailure(undefined);
      return true;
    },
    [clearEmailError, clearSsoRecovery]
  );

  const finishAction = useCallback((action: Exclude<BusyAction, undefined>) => {
    if (busyRef.current === action) {
      busyRef.current = undefined;
      setBusy(undefined);
    }
  }, []);

  const googleConfigured =
    Boolean(GOOGLE_WEB_CLIENT_ID) && (Platform.OS !== 'ios' || Boolean(GOOGLE_IOS_CLIENT_ID));

  const reportFailure = useCallback(
    (message: string) => {
      if (pendingLink) {
        setLinkFailure({ message, retryable: true });
        return;
      }
      toast.error(message);
    },
    [pendingLink]
  );

  const announceSignedIn = useCallback(() => {
    // A native sign-in only settles an existing account, and the browser return carries no
    // created flag: an ordinary returning sign-in must not be announced as a new account.
    if (pendingLink) {
      binding?.onPendingLinkResolved();
    }
  }, [binding, pendingLink]);

  const signInWithApple = useCallback(async () => {
    if (!startAction('apple')) {
      return;
    }
    const controller = new AbortController();
    activeNativeController = controller;
    try {
      const challenge = await requestNativeChallenge('apple');
      if (challenge.method !== 'apple') {
        throw new MobileUtsError('invalid_response');
      }
      const available = await AppleAuthentication.isAvailableAsync().catch(() => false);
      if (!available) {
        reportFailure(i18n.t('login.couldNotCompleteSignIn'));
        return;
      }
      const credential = await AppleAuthentication.signInAsync({
        requestedScopes: [
          AppleAuthentication.AppleAuthenticationScope.FULL_NAME,
          AppleAuthentication.AppleAuthenticationScope.EMAIL,
        ],
        nonce: challenge.nonce,
      });
      if (!credential.identityToken) {
        reportFailure(i18n.t('login.couldNotCompleteSignIn'));
        return;
      }
      const session = await completeNativeSignIn(
        { method: 'apple', idToken: credential.identityToken },
        challenge,
        controller.signal
      );
      if (!session) {
        return;
      }
      await signInWithUtsSession(session, controller.signal);
      announceSignedIn();
    } catch (error) {
      if (platformErrorCode(error) === 'ERR_REQUEST_CANCELED') {
        return;
      }
      if (error instanceof MobileUtsError && error.code === 'sso_required') {
        handleSsoError('', undefined);
        return;
      }
      if (isLinkRequired(error)) {
        reportFailure(signupStepUpMessage(undefined, { apple: false, google: false }));
        return;
      }
      reportFailure(refusalMessage(error));
    } finally {
      if (activeNativeController === controller) {
        activeNativeController = undefined;
      }
      finishAction('apple');
    }
  }, [
    announceSignedIn,
    finishAction,
    handleSsoError,
    reportFailure,
    signInWithUtsSession,
    startAction,
  ]);

  const signInWithGoogle = useCallback(async () => {
    if (!startAction('google')) {
      return;
    }
    const controller = new AbortController();
    activeNativeController = controller;
    const isAborted = () => controller.signal.aborted;
    const fallBackToBrowser = async () => {
      if (isAborted()) {
        return;
      }
      try {
        await signInWithUts(controller.signal, { kind: 'provider', provider: 'google' });
      } catch (fallbackError) {
        if (!isAborted()) {
          reportFailure(refusalMessage(fallbackError));
        }
      }
    };
    try {
      // Unsupported iOS lacks App Attest, so native settlement cannot succeed there; use the
      // Turnstile-verified browser Google flow directly.
      if (!googleConfigured || (Platform.OS === 'ios' && !hasAttestationCapability())) {
        await fallBackToBrowser();
        return;
      }
      const challenge = await requestNativeChallenge('google');
      if (isAborted()) {
        return;
      }
      if (challenge.method !== 'google') {
        throw new MobileUtsError('invalid_response');
      }
      const nativeResult = await signInWithNativeGoogle({
        webClientId: GOOGLE_WEB_CLIENT_ID,
        iosClientId: GOOGLE_IOS_CLIENT_ID,
        nonce: challenge.nonce,
      });
      if (isAborted() || nativeResult.kind === 'canceled') {
        return;
      }
      if (nativeResult.kind === 'unavailable') {
        await fallBackToBrowser();
        return;
      }
      if (nativeResult.kind === 'failed') {
        reportFailure(i18n.t('login.couldNotCompleteSignIn'));
        return;
      }
      const session = await completeNativeSignIn(
        { method: 'google', idToken: nativeResult.idToken },
        challenge,
        controller.signal
      );
      if (!session) {
        return;
      }
      await signInWithUtsSession(session, controller.signal);
      announceSignedIn();
    } catch (error) {
      if (isAborted()) {
        return;
      }
      if (error instanceof MobileUtsError && error.code === 'sso_required') {
        handleSsoError('', undefined);
        return;
      }
      // On Android devices without certified Play Integrity (e.g., GrapheneOS with Sandboxed Play
      // Services) or when a Google account is not yet linked (`link_required`), fall back to the
      // Turnstile-verified UTS browser Google flow. Supported iOS never downgrades on App Attest
      // refusal.
      if (
        isLinkRequired(error) ||
        (Platform.OS === 'android' &&
          error instanceof MobileUtsError &&
          (error.code === 'attestation_unavailable' || error.code === 'device_attestation_refused'))
      ) {
        await fallBackToBrowser();
        return;
      }
      reportFailure(refusalMessage(error));
    } finally {
      if (activeNativeController === controller) {
        activeNativeController = undefined;
      }
      finishAction('google');
    }
  }, [
    announceSignedIn,
    finishAction,
    googleConfigured,
    handleSsoError,
    reportFailure,
    signInWithUts,
    signInWithUtsSession,
    startAction,
  ]);

  const signInWithPasskey = useCallback(async () => {
    if (!startAction('passkey')) {
      return;
    }
    const controller = new AbortController();
    activeNativeController = controller;
    try {
      const challenge = await requestNativeChallenge('passkey');
      if (challenge.method !== 'passkey') {
        throw new MobileUtsError('invalid_response');
      }
      const response = await authenticateWithPasskey(challenge.options).catch(
        (passkeyError: unknown) => {
          // Classify only platform passkey-ceremony errors so unrelated downstream errors
          // (e.g. token exchange or session setup) are never silenced as a dismissed prompt.
          const failure = classifyPasskeyError(passkeyError);
          if (failure === 'cancelled') {
            return null;
          }
          if (failure !== 'failed') {
            reportFailure(i18n.t(passkeyFailureKey(failure)));
            return null;
          }
          throw passkeyError;
        }
      );
      if (!response) {
        return;
      }
      const session = await completeNativeSignIn(
        { method: 'passkey', response },
        challenge,
        controller.signal
      );
      if (!session) {
        return;
      }
      await signInWithUtsSession(session, controller.signal);
      announceSignedIn();
    } catch (error) {
      if (error instanceof MobileUtsError && error.code === 'sso_required') {
        handleSsoError('', undefined);
        return;
      }
      if (isLinkRequired(error)) {
        reportFailure(signupStepUpMessage(undefined, { apple: false, google: false }));
        return;
      }
      reportFailure(refusalMessage(error));
    } finally {
      if (activeNativeController === controller) {
        activeNativeController = undefined;
      }
      finishAction('passkey');
    }
  }, [
    announceSignedIn,
    finishAction,
    handleSsoError,
    reportFailure,
    signInWithUtsSession,
    startAction,
  ]);

  const requestEmailCode = useCallback(
    async (rawEmail: string) => {
      const email = rawEmail.trim().toLowerCase();
      if (!email) {
        setEmailErrorKey('login.pleaseEnterEmail');
        return false;
      }
      if (!emailAddressSchema.safeParse(email).success) {
        setEmailErrorKey(mapErrorKey('INVALID_REQUEST'));
        return false;
      }
      if (!startAction('otp-send')) {
        toast.error(i18n.t('login.couldNotCompleteSignIn'));
        return false;
      }
      try {
        const started = await startNativeEmailSignIn(email);
        if (!started.withCode) {
          // Sign-in codes are stopped for this address: only the emailed link carries the
          // sign-in, and that link completes on the browser sign-in page, not in the app.
          setEmailErrorKey('authErrors.emailLinkSent');
          return false;
        }
        return true;
      } catch (error) {
        if (error instanceof MobileUtsError && error.code === 'sso_required') {
          handleSsoError(email, undefined);
        } else {
          reportFailure(refusalMessage(error));
        }
        return false;
      } finally {
        finishAction('otp-send');
      }
    },
    [finishAction, handleSsoError, reportFailure, startAction]
  );

  const verifyEmailCode = useCallback(
    async (rawEmail: string, code: string): Promise<EmailCodeVerifyResult> => {
      const email = rawEmail.trim().toLowerCase();
      if (!startAction('otp-verify')) {
        return { ok: false, message: i18n.t('login.couldNotCompleteSignIn') };
      }
      const controller = new AbortController();
      activeNativeController = controller;
      try {
        const session = await completeNativeSignIn(
          { method: 'email_otp', email, code },
          undefined,
          controller.signal
        );
        if (!session) {
          return { ok: false, message: i18n.t('login.couldNotCompleteSignIn') };
        }
        await signInWithUtsSession(session, controller.signal);
        announceSignedIn();
        return { ok: true };
      } catch (error) {
        if (error instanceof MobileUtsError && error.code === 'sso_required') {
          handleSsoError(email, undefined);
        }
        if (isLinkRequired(error)) {
          return {
            ok: false,
            message: signupStepUpMessage(undefined, { apple: false, google: false }, 'code'),
            recovery: 'options',
            deadEnd: true,
          };
        }
        if (error instanceof MobileUtsError && error.code === 'codes_stopped') {
          // Codes are stopped for the address: no new code arrives, so the options control (the
          // emailed link and the browser sign-in) is the way on; the copy names the link.
          return {
            ok: false,
            message: i18n.t('authErrors.emailCodesStopped'),
            recovery: 'options',
            deadEnd: true,
          };
        }
        if (
          error instanceof MobileUtsError &&
          (error.code === 'email_unverified' || error.code === 'method_in_use')
        ) {
          // The code step already consumed the OTP, so another code cannot clear this refusal:
          // the account's existing sign-in method, under the methods control, is the way on.
          // `authErrors.differentOauth` names that control; keep `authErrors.emailUnverified`
          // for the OAuth sign-in path where email sign-in is still the next step.
          return {
            ok: false,
            message: i18n.t('authErrors.differentOauth'),
            recovery: 'options',
            deadEnd: true,
          };
        }
        if (
          error instanceof MobileUtsError &&
          (error.code === 'attestation_unavailable' || error.code === 'device_attestation_refused')
        ) {
          return {
            ok: false,
            message: refusalMessage(error),
            recovery: 'options',
            deadEnd: true,
          };
        }
        const refusal = { ok: false as const, message: refusalMessage(error) };
        // `authErrors.invalidCode` names the resend and the other sign-in methods, so the step
        // offers the methods control that copy promises.
        return error instanceof MobileUtsError && error.code === 'invalid_code'
          ? { ...refusal, recovery: 'options' }
          : refusal;
      } finally {
        if (activeNativeController === controller) {
          activeNativeController = undefined;
        }
        finishAction('otp-verify');
      }
    },
    [announceSignedIn, finishAction, handleSsoError, signInWithUtsSession, startAction]
  );

  return {
    busy,
    emailErrorKey,
    clearEmailError,
    googleConfigured,
    signInWithApple,
    signInWithGoogle,
    signInWithPasskey,
    requestEmailCode,
    verifyEmailCode,
    ssoRecovery,
    clearSsoRecovery,
    handleSsoError,
    pendingLinkFailure: linkFailure,
    clearPendingLinkFailure,
  };
}
