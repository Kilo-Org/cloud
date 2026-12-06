/* eslint-disable max-lines -- the hook owns the Apple, Google, passkey, and email-OTP paths in one place so they share the busy guard and the error mapping */
import * as AppleAuthentication from 'expo-apple-authentication';
import { GoogleSignin } from '@react-native-google-signin/google-signin';
import { useCallback, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { toast } from 'sonner-native';
import { z } from 'zod';

import { i18n } from '@/i18n';
import { useAuth } from '@/lib/auth/auth-context';
import {
  type AuthErrorMessageKey,
  mapErrorKey,
  signupStepUpMessage,
} from '@/lib/auth/auth-error-messages';
import { type PendingLinkOffer } from '@/lib/auth/native-auth-contract';
import { authenticateWithPasskey } from '@/lib/auth/passkey-client';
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

// Module-level guard — GoogleSignin.configure() is cheap but re-calling it
// on every button press is pointless.
let googleSignInConfigured = false;

// The native sign-in a browser sign-in supersedes: one screen starts it, so the screen cancels it
// when the person switches to the browser instead.
let activeNativeController: AbortController | undefined = undefined;

/** Aborts the native sign-in in progress, if any (the browser handoff owns sign-in from then on). */
export function abortPendingNativeSignIn(): void {
  activeNativeController?.abort();
  activeNativeController = undefined;
}

function ensureGoogleConfigured() {
  if (googleSignInConfigured) {
    return;
  }
  GoogleSignin.configure({
    webClientId: GOOGLE_WEB_CLIENT_ID,
    iosClientId: GOOGLE_IOS_CLIENT_ID,
    offlineAccess: true,
  });
  googleSignInConfigured = true;
}

export type BusyAction = 'apple' | 'google' | 'passkey' | 'otp-send' | 'otp-verify' | undefined;

/**
 * An inline refusal on the code step. `recovery: 'options'` marks a refusal no further code can
 * clear, so the step offers the other sign-in methods its message names.
 */
export type EmailCodeRefusal = {
  ok: false;
  message: string;
  /** A refusal no further code can clear, so the step offers the other sign-in methods. */
  recovery?: 'options';
};

/** Outcome of an email-code verification attempt: a token, or an inline refusal. */
type EmailCodeVerifyResult = { ok: true } | EmailCodeRefusal;

type EmailErrorKey = 'login.pleaseEnterEmail' | AuthErrorMessageKey;

type PendingLinkFailure = { message: string; retryable: boolean };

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
function refusalMessage(): string {
  return i18n.t('login.couldNotCompleteSignIn');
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
  const { signInWithUtsSession } = useAuth();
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
      reportFailure(refusalMessage());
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
    try {
      ensureGoogleConfigured();
      await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });
      const challenge = await requestNativeChallenge('google');
      if (challenge.method !== 'google') {
        throw new MobileUtsError('invalid_response');
      }
      const response = await GoogleSignin.signIn();
      if (response.type === 'cancelled') {
        return;
      }
      const idToken = response.data.idToken;
      if (!idToken) {
        reportFailure(i18n.t('login.couldNotCompleteSignIn'));
        return;
      }
      const session = await completeNativeSignIn(
        { method: 'google', idToken },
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
      reportFailure(refusalMessage());
    } finally {
      if (activeNativeController === controller) {
        activeNativeController = undefined;
      }
      finishAction('google');
    }
  }, [
    announceSignedIn,
    finishAction,
    handleSsoError,
    reportFailure,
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
      const response = await authenticateWithPasskey(challenge.options);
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
      reportFailure(refusalMessage());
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
          setEmailErrorKey('authErrors.signupStepUp');
          return false;
        }
        return true;
      } catch (error) {
        if (error instanceof MobileUtsError && error.code === 'sso_required') {
          handleSsoError(email, undefined);
        } else {
          reportFailure(refusalMessage());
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
          };
        }
        return { ok: false, message: refusalMessage() };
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

export type { PendingLinkOffer };
