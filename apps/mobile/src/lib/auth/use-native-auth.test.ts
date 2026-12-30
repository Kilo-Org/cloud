/* eslint-disable max-lines -- the SSO recovery and created-account announcement suites share one hook harness */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as React from 'react';
import { act, TestRenderer } from '@/test/renderer';

import { getAdmission } from '@/lib/auth/admission';
import type * as AdmissionTypes from '@/lib/auth/admission';
import type * as AuthFetchTypes from '@/lib/auth/auth-fetch';
import type * as PasskeyClient from '@/lib/auth/passkey-client';
import { type EmailCodeVerifyResult } from '@/lib/auth/use-native-auth';
import { type MobileUtsSession } from '@/lib/auth/uts-session';
import { type UtsNativeChallengeResponse } from '@kilocode/uts-contracts';

import { type PendingLinkOffer } from '@/lib/auth/native-auth-contract';

// The hook's sign-in call is the observable end of every provider path.
const authMock = vi.hoisted(() => ({ signInWithUts: vi.fn(), signInWithUtsSession: vi.fn() }));
const platformMock = vi.hoisted(() => ({ OS: 'ios' as 'ios' | 'android' }));
const appIntegrityMock = vi.hoisted(() => ({ isSupported: false }));
const mockSignInWithNativeGoogle = vi.hoisted(() => vi.fn());

// Mock @/lib/config to avoid pulling in react-native at module import time.
vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'http://localhost:3000',
  GOOGLE_IOS_CLIENT_ID: 'ios-client-id',
  GOOGLE_WEB_CLIENT_ID: 'web-client-id',
}));

// Mock react-native Platform for admission module import.
vi.mock('react-native', () => ({
  Platform: platformMock,
}));

vi.mock('@/lib/auth/google-signin-client', () => ({
  signInWithNativeGoogle: mockSignInWithNativeGoogle,
}));

vi.mock('expo-application', () => ({
  nativeApplicationVersion: '1.0.4',
}));

// The admission module is imported for real (importOriginal), and these native
// modules would pull in expo-modules-core, which needs a device runtime.
vi.mock('@expo/app-integrity', () => ({
  get isSupported() {
    return appIntegrityMock.isSupported;
  },
  generateKeyAsync: vi.fn(),
  attestKeyAsync: vi.fn(),
  generateAssertionAsync: vi.fn(),
  prepareIntegrityTokenProviderAsync: vi.fn(),
  requestIntegrityCheckAsync: vi.fn(),
}));

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));

// Mock dependencies of use-native-auth.ts so we can import production helpers.
const appleMock = vi.hoisted(() => ({ isAvailableAsync: vi.fn() }));
vi.mock('expo-apple-authentication', () => ({
  AppleAuthenticationScope: { FULL_NAME: 0, EMAIL: 1 },
  formatFullName: vi.fn(),
  signInAsync: vi.fn(),
  isAvailableAsync: appleMock.isAvailableAsync,
}));

vi.mock('sonner-native', () => ({
  toast: { error: vi.fn() },
}));

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 1 },
  digestStringAsync: vi.fn(),
  getRandomBytesAsync: vi.fn(),
}));

vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({
    signInWithUts: authMock.signInWithUts,
    signInWithUtsSession: authMock.signInWithUtsSession,
  }),
}));

// The passkey ceremony itself is covered by passkey-client.test.ts; only the
// hook's wiring over its result is under test here.
vi.mock('@/lib/auth/passkey-client', async importOriginal => ({
  ...(await importOriginal<typeof PasskeyClient>()),
  authenticateWithPasskey: vi.fn(),
}));

// The issuer's native endpoints are a network boundary; the hook's mapping of
// their answers is what these cases drive.
const nativeSigninMock = vi.hoisted(() => ({
  requestNativeChallenge: vi.fn(),
  completeNativeSignIn: vi.fn(),
  startNativeEmailSignIn: vi.fn(),
}));
vi.mock('@/lib/auth/uts-native-signin', () => nativeSigninMock);

// Mock getAdmission so resolveAdmission tests can control the three paths:
// success with payload, success with undefined, and throw.
vi.mock('@/lib/auth/admission', async importOriginal => {
  const mod = await importOriginal<typeof AdmissionTypes>();
  return {
    ...mod,
    getAdmission: vi.fn(),
  };
});

const sentryMock = vi.hoisted(() => ({ addBreadcrumb: vi.fn() }));
vi.mock('@sentry/react-native', () => sentryMock);

// postAuth is the single fetch boundary for native auth; stub it so the SSO
// recovery path can be driven without a network.
vi.mock('@/lib/auth/auth-fetch', async importOriginal => {
  const mod = await importOriginal<typeof AuthFetchTypes>();
  return {
    ...mod,
    postAuth: vi.fn(),
  };
});

// ── Imports (all after vi.mock hoisting) ───────────────────────────────

const { defaultErrorMessage, mapError, mapErrorKey, retryableAdmissionError } =
  await import('@/lib/auth/auth-error-messages');

const { resolveAdmission } = await import('@/lib/auth/resolve-admission');

const { GOOGLE_WEB_CLIENT_ID } = await import('@/lib/config');
const { toast } = await import('sonner-native');
const { announcingToast } = await import('@/lib/a11y/announcing-toast');
const { i18n } = await import('@/i18n');

const mockGetAdmission = vi.mocked(getAdmission);

const { abortPendingNativeSignIn, useNativeAuth } = await import('@/lib/auth/use-native-auth');
const { authenticateWithPasskey } = await import('@/lib/auth/passkey-client');
const mockAuthenticateWithPasskey = vi.mocked(authenticateWithPasskey);
const { requestNativeChallenge, completeNativeSignIn, startNativeEmailSignIn } =
  await import('@/lib/auth/uts-native-signin');
const mockRequestChallenge = vi.mocked(requestNativeChallenge);
const mockCompleteSignIn = vi.mocked(completeNativeSignIn);
const mockStartEmailSignIn = vi.mocked(startNativeEmailSignIn);
const { MobileUtsError } = await import('@/lib/auth/uts-error');
const AppleAuthentication = await import('expo-apple-authentication');

// ── C12: Config invariant ────────────────────────────────────────────────

describe('Google sign-in configuration', () => {
  it('GOOGLE_WEB_CLIENT_ID equals the expected web client ID', () => {
    expect(GOOGLE_WEB_CLIENT_ID).toBe('web-client-id');
  });
});

// ── Production error mapping ────────────────────────────────────────────

describe('use-native-auth error mapping', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    [
      'INVALID_CODE',
      "That code is incorrect or expired. Use 'Resend code' or 'More sign-in options'.",
    ],
    ['TOO_MANY_ATTEMPTS', 'Too many attempts. Please request a new code.'],
    ['RATE_LIMITED', 'Too many sign-in attempts. Please wait and try again.'],
    ['CODE_IN_PROGRESS', 'Your code is being processed. Wait a moment and try again.'],
    ['INVALID_EMAIL', 'Unable to deliver email to this address. Please use a different email.'],
    ['EMAIL_DELIVERY_FAILED', 'Email delivery is temporarily unavailable. Please try again later.'],
  ] as const)('maps %s to a user-facing message', (code, message) => {
    // Exercise production mapError against the production AUTH_ERROR_KEYS map.
    const result = mapError(code);
    expect(result).toBe(message);

    // Error messages must never contain words like "uuid" or "challenge".
    expect(result).not.toMatch(/uuid|challenge/i);
  });

  it('returns the default error message for an undefined code', () => {
    expect(mapError(undefined)).toBe(defaultErrorMessage());
  });

  it('returns the default error message for an empty-string code', () => {
    expect(mapError('')).toBe(defaultErrorMessage());
  });

  it('returns the default error message for an unknown code', () => {
    expect(mapError('NONEXISTENT_CODE')).toBe(defaultErrorMessage());
  });

  it('has a retryable admission error constant', () => {
    const message = retryableAdmissionError();
    // A retryable admission refusal says what failed and offers the retry, and
    // it must not diagnose a network cause the client has not proven.
    expect(message).toMatch(/verify this device/i);
    expect(message).toMatch(/try again/i);
    expect(message).not.toMatch(/connection|network/i);
  });

  it('ADMISSION_REQUIRED message includes the More sign-in options CTA', () => {
    const message = mapError('ADMISSION_REQUIRED');
    expect(message).toContain('More sign-in options');
    // Non-retryable: must not suggest trying again.
    expect(message).not.toMatch(/try again|retry/i);
  });
});

// ── Production resolveAdmission ─────────────────────────────────────────

describe('resolveAdmission', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns { admission } when getAdmission yields a payload', async () => {
    const payload = {
      platform: 'ios' as const,
      kind: 'attestation' as const,
      challenge: 'server-challenge',
      payload: '',
    };
    mockGetAdmission.mockResolvedValue(payload);

    const result = await resolveAdmission();
    expect(result).toEqual({ admission: payload });
  });

  it('returns { admission: undefined } when getAdmission returns undefined', async () => {
    mockGetAdmission.mockResolvedValue(undefined);

    const result = await resolveAdmission();
    expect(result).toEqual({ admission: undefined });
  });

  it('shows retryable toast and throws ADMISSION_CHALLENGE_FAILED on any error', async () => {
    mockGetAdmission.mockRejectedValue(new Error('Network error'));

    await expect(resolveAdmission()).rejects.toThrow('admission_challenge_failed');
    expect(toast.error).toHaveBeenCalledWith(retryableAdmissionError());
  });

  it('shows retryable toast and throws on JSON parse failure', async () => {
    mockGetAdmission.mockRejectedValue(new SyntaxError('Unexpected token'));

    await expect(resolveAdmission()).rejects.toThrow('admission_challenge_failed');
    expect(toast.error).toHaveBeenCalledWith(retryableAdmissionError());
  });
});

// ── Hook harness ───────────────────────────────────────────────────────

type NativeAuthResult = ReturnType<typeof useNativeAuth>;
type NativeAuthBinding = Parameters<typeof useNativeAuth>[0];

function NativeAuthHarness({
  resultRef,
  binding,
}: {
  resultRef: { current: NativeAuthResult | null };
  binding?: NativeAuthBinding;
}) {
  const result = useNativeAuth(binding);
  resultRef.current = result;
  return null;
}

async function mountNativeAuth(
  binding?: NativeAuthBinding
): Promise<{ current: NativeAuthResult | null }> {
  const resultRef: { current: NativeAuthResult | null } = { current: null };
  await act(async () => {
    TestRenderer.create(React.createElement(NativeAuthHarness, { resultRef, binding }));
    await Promise.resolve();
  });
  return resultRef;
}

const SESSION: MobileUtsSession = {
  key: 'k'.repeat(64),
  refreshToken: 'refresh-token',
  subject: { userId: 'user-1', grantId: 'grant-1' },
  tokens: new Map([
    ['kilo-api:profile.read', { value: 'access-token', expiresAt: Date.now() + 3_600_000 }],
  ]),
};

const APPLE_CHALLENGE: UtsNativeChallengeResponse = {
  method: 'apple',
  challenge_id: 'apple-challenge-id',
  challenge: 'apple-challenge',
  nonce: 'apple-nonce',
  expires_in: 300,
};

const PASSKEY_CHALLENGE: UtsNativeChallengeResponse = {
  method: 'passkey',
  options: { challenge: 'ceremony-challenge' },
  expires_in: 300,
};

const PENDING_OFFER: PendingLinkOffer = {
  token: 'link-token',
  provider: 'github',
  email: 'person@example.com',
  methods: ['github'],
  emailCode: true,
  expiresAt: Date.now() + 600_000,
};

/** The hook instance a mounted result ref holds, or a failure if nothing mounted. */
function mounted(resultRef: { current: NativeAuthResult | null }): NativeAuthResult {
  if (resultRef.current === null) {
    throw new Error('useNativeAuth did not mount');
  }
  return resultRef.current;
}

describe('useNativeAuth apple sign-in', () => {
  beforeEach(() => {
    mockRequestChallenge.mockResolvedValue(APPLE_CHALLENGE);
    appleMock.isAvailableAsync.mockResolvedValue(true);
    vi.mocked(AppleAuthentication.signInAsync).mockResolvedValue({
      user: 'apple-user',
      state: null,
      fullName: null,
      email: 'person@example.com',
      realUserStatus: 0,
      identityToken: 'apple-id-token',
      authorizationCode: 'apple-code',
    });
    mockCompleteSignIn.mockResolvedValue(SESSION);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('settles the Apple identity token through the native endpoint and the UTS session', async () => {
    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithApple();
    });

    expect(mockRequestChallenge).toHaveBeenCalledWith('apple');
    expect(mockCompleteSignIn).toHaveBeenCalledWith(
      { method: 'apple', idToken: 'apple-id-token' },
      APPLE_CHALLENGE,
      expect.any(AbortSignal)
    );
    expect(authMock.signInWithUtsSession).toHaveBeenCalledWith(SESSION, expect.any(AbortSignal));
    // A returning sign-in must not be announced as a created account.
    expect(announcingToast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('reports an unavailable Apple button without completing a sign-in', async () => {
    appleMock.isAvailableAsync.mockResolvedValue(false);
    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithApple();
    });

    expect(mockCompleteSignIn).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(i18n.t('login.couldNotCompleteSignIn'));
  });

  it('stays quiet when the sheet is cancelled', async () => {
    vi.mocked(AppleAuthentication.signInAsync).mockRejectedValue({ code: 'ERR_REQUEST_CANCELED' });
    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithApple();
    });

    expect(mockCompleteSignIn).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('hands an SSO refusal to the recovery screen instead of a toast', async () => {
    mockCompleteSignIn.mockRejectedValue(new MobileUtsError('sso_required'));
    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithApple();
    });

    expect(mounted(resultRef).ssoRecovery).toEqual({ email: '', ssoOrganizationId: undefined });
    expect(toast.error).not.toHaveBeenCalled();
    expect(authMock.signInWithUtsSession).not.toHaveBeenCalled();
  });

  it('toasts the refusal copy when the ceremony fails', async () => {
    mockCompleteSignIn.mockRejectedValue(new Error('network'));
    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithApple();
    });

    expect(toast.error).toHaveBeenCalledWith(i18n.t('login.couldNotCompleteSignIn'));
  });

  it('keeps the email-confirmation copy when OAuth sign-in needs the mailbox step-up', async () => {
    mockCompleteSignIn.mockRejectedValue(new MobileUtsError('email_unverified'));
    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithApple();
    });

    expect(toast.error).toHaveBeenCalledWith(i18n.t('authErrors.emailUnverified'));
  });
});

describe('useNativeAuth google sign-in', () => {
  const GOOGLE_CHALLENGE: UtsNativeChallengeResponse = {
    method: 'google',
    challenge_id: 'google-challenge-id-1',
    challenge: 'google-challenge-1',
    nonce: 'google-oidc-nonce-1',
    expires_in: 300,
  };

  afterEach(() => {
    vi.clearAllMocks();
    platformMock.OS = 'ios';
    appIntegrityMock.isSupported = false;
  });

  it('completes native Google sign-in with the issuer OIDC nonce on supported iOS', async () => {
    platformMock.OS = 'ios';
    appIntegrityMock.isSupported = true;
    mockRequestChallenge.mockResolvedValue(GOOGLE_CHALLENGE);
    mockSignInWithNativeGoogle.mockResolvedValue({ kind: 'token', idToken: 'google-id-token-ios' });
    mockCompleteSignIn.mockResolvedValue(SESSION);
    authMock.signInWithUtsSession.mockResolvedValue(undefined);

    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithGoogle();
    });

    expect(mockRequestChallenge).toHaveBeenCalledExactlyOnceWith('google');
    expect(mockSignInWithNativeGoogle).toHaveBeenCalledExactlyOnceWith({
      webClientId: 'web-client-id',
      iosClientId: 'ios-client-id',
      nonce: 'google-oidc-nonce-1',
    });
    expect(mockCompleteSignIn).toHaveBeenCalledExactlyOnceWith(
      { method: 'google', idToken: 'google-id-token-ios' },
      GOOGLE_CHALLENGE,
      expect.any(AbortSignal)
    );
    expect(authMock.signInWithUtsSession).toHaveBeenCalledExactlyOnceWith(
      SESSION,
      expect.any(AbortSignal)
    );
    expect(authMock.signInWithUts).not.toHaveBeenCalled();
  });

  it('completes native Google sign-in with the issuer OIDC nonce on Android', async () => {
    platformMock.OS = 'android';
    mockRequestChallenge.mockResolvedValue(GOOGLE_CHALLENGE);
    mockSignInWithNativeGoogle.mockResolvedValue({
      kind: 'token',
      idToken: 'google-id-token-android',
    });
    mockCompleteSignIn.mockResolvedValue(SESSION);
    authMock.signInWithUtsSession.mockResolvedValue(undefined);

    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithGoogle();
    });

    expect(mockSignInWithNativeGoogle).toHaveBeenCalledExactlyOnceWith({
      webClientId: 'web-client-id',
      iosClientId: 'ios-client-id',
      nonce: 'google-oidc-nonce-1',
    });
    expect(authMock.signInWithUtsSession).toHaveBeenCalledExactlyOnceWith(
      SESSION,
      expect.any(AbortSignal)
    );
    expect(authMock.signInWithUts).not.toHaveBeenCalled();
  });

  it('stays silent and does not open the browser when native Google sign-in is canceled', async () => {
    platformMock.OS = 'android';
    mockRequestChallenge.mockResolvedValue(GOOGLE_CHALLENGE);
    mockSignInWithNativeGoogle.mockResolvedValue({ kind: 'canceled' });

    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithGoogle();
    });

    expect(authMock.signInWithUts).not.toHaveBeenCalled();
    expect(mockCompleteSignIn).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('falls back to browser Google sign-in when native Google is unavailable (GrapheneOS / non-Play)', async () => {
    platformMock.OS = 'android';
    mockRequestChallenge.mockResolvedValue(GOOGLE_CHALLENGE);
    mockSignInWithNativeGoogle.mockResolvedValue({ kind: 'unavailable' });
    authMock.signInWithUts.mockResolvedValue(undefined);

    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithGoogle();
    });

    expect(authMock.signInWithUts).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), {
      kind: 'provider',
      provider: 'google',
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('falls back to browser Google sign-in on Android Play Integrity refusal (GrapheneOS Sandboxed Play)', async () => {
    platformMock.OS = 'android';
    mockRequestChallenge.mockResolvedValue(GOOGLE_CHALLENGE);
    mockSignInWithNativeGoogle.mockResolvedValue({
      kind: 'token',
      idToken: 'google-id-token-graphene',
    });
    mockCompleteSignIn.mockRejectedValue(new MobileUtsError('device_attestation_refused'));
    authMock.signInWithUts.mockResolvedValue(undefined);

    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithGoogle();
    });

    expect(authMock.signInWithUts).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), {
      kind: 'provider',
      provider: 'google',
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('does NOT fall back to browser on supported iOS App Attest refusal', async () => {
    platformMock.OS = 'ios';
    appIntegrityMock.isSupported = true;
    mockRequestChallenge.mockResolvedValue(GOOGLE_CHALLENGE);
    mockSignInWithNativeGoogle.mockResolvedValue({ kind: 'token', idToken: 'google-id-token-ios' });
    mockCompleteSignIn.mockRejectedValue(new MobileUtsError('device_attestation_refused'));

    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithGoogle();
    });

    expect(authMock.signInWithUts).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(i18n.t('authErrors.admissionRequired'));
  });

  it('falls back to browser Google sign-in when UTS returns link_required for a new or unlinked account', async () => {
    platformMock.OS = 'ios';
    appIntegrityMock.isSupported = true;
    mockRequestChallenge.mockResolvedValue(GOOGLE_CHALLENGE);
    mockSignInWithNativeGoogle.mockResolvedValue({ kind: 'token', idToken: 'google-id-token-new' });
    mockCompleteSignIn.mockRejectedValue(new MobileUtsError('link_required'));
    authMock.signInWithUts.mockResolvedValue(undefined);

    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithGoogle();
    });

    expect(authMock.signInWithUts).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), {
      kind: 'provider',
      provider: 'google',
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('uses browser Google sign-in directly on unsupported iOS without App Attest', async () => {
    platformMock.OS = 'ios';
    appIntegrityMock.isSupported = false;
    authMock.signInWithUts.mockResolvedValue(undefined);

    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithGoogle();
    });

    expect(mockRequestChallenge).not.toHaveBeenCalled();
    expect(mockSignInWithNativeGoogle).not.toHaveBeenCalled();
    expect(authMock.signInWithUts).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), {
      kind: 'provider',
      provider: 'google',
    });
  });

  it('reports native Google failure without opening the browser', async () => {
    platformMock.OS = 'android';
    mockRequestChallenge.mockResolvedValue(GOOGLE_CHALLENGE);
    mockSignInWithNativeGoogle.mockResolvedValue({ kind: 'failed' });

    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithGoogle();
    });

    expect(authMock.signInWithUts).not.toHaveBeenCalled();
    expect(mockCompleteSignIn).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(i18n.t('login.couldNotCompleteSignIn'));
  });

  it('activates SSO recovery when native Google exchange returns sso_required', async () => {
    platformMock.OS = 'android';
    mockRequestChallenge.mockResolvedValue(GOOGLE_CHALLENGE);
    mockSignInWithNativeGoogle.mockResolvedValue({
      kind: 'token',
      idToken: 'google-id-token-sso',
    });
    mockCompleteSignIn.mockRejectedValue(new MobileUtsError('sso_required'));

    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithGoogle();
    });

    expect(authMock.signInWithUts).not.toHaveBeenCalled();
    expect(mounted(resultRef).ssoRecovery).not.toBeNull();
  });

  it('ignores a stale native Google token when aborted mid-ceremony', async () => {
    platformMock.OS = 'android';
    mockRequestChallenge.mockResolvedValue(GOOGLE_CHALLENGE);
    const { promise: nativePromise, resolve: resolveNative } = Promise.withResolvers<{
      kind: 'token';
      idToken: string;
    }>();
    mockSignInWithNativeGoogle.mockReturnValue(nativePromise);

    const resultRef = await mountNativeAuth();
    let signInPromise: Promise<void> = Promise.resolve();
    await act(() => {
      signInPromise = mounted(resultRef).signInWithGoogle();
    });
    abortPendingNativeSignIn();
    await act(async () => {
      resolveNative({ kind: 'token', idToken: 'stale-google-token' });
      await signInPromise;
    });

    expect(mockCompleteSignIn).not.toHaveBeenCalled();
    expect(authMock.signInWithUts).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('reports a failed browser fallback attempt with the refusal copy', async () => {
    platformMock.OS = 'ios';
    appIntegrityMock.isSupported = false;
    authMock.signInWithUts.mockRejectedValue(new Error('network'));

    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithGoogle();
    });

    expect(toast.error).toHaveBeenCalledWith(i18n.t('login.couldNotCompleteSignIn'));
  });
});

describe('useNativeAuth passkey sign-in', () => {
  beforeEach(() => {
    mockRequestChallenge.mockResolvedValue(PASSKEY_CHALLENGE);
    mockAuthenticateWithPasskey.mockResolvedValue({
      id: 'credential-1',
      type: 'public-key',
      response: {},
    });
    mockCompleteSignIn.mockResolvedValue(SESSION);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('settles the passkey assertion through the native endpoint and the UTS session', async () => {
    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithPasskey();
    });

    expect(mockAuthenticateWithPasskey).toHaveBeenCalledWith({ challenge: 'ceremony-challenge' });
    expect(mockCompleteSignIn).toHaveBeenCalledWith(
      { method: 'passkey', response: { id: 'credential-1', type: 'public-key', response: {} } },
      PASSKEY_CHALLENGE,
      expect.any(AbortSignal)
    );
    expect(authMock.signInWithUtsSession).toHaveBeenCalledWith(SESSION, expect.any(AbortSignal));
  });

  it('stops when the sheet produces no credential', async () => {
    mockAuthenticateWithPasskey.mockResolvedValue(null);
    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithPasskey();
    });

    expect(mockCompleteSignIn).not.toHaveBeenCalled();
    expect(authMock.signInWithUtsSession).not.toHaveBeenCalled();
  });

  it('stays silent when the person dismisses the Face ID sheet', async () => {
    mockAuthenticateWithPasskey.mockRejectedValue(
      Object.assign(new Error('The operation was cancelled'), { name: 'UserCancelledException' })
    );
    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithPasskey();
    });

    expect(mockCompleteSignIn).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('names a missing passkey instead of the generic refusal', async () => {
    mockAuthenticateWithPasskey.mockRejectedValue(new Error('NoCredentials'));
    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithPasskey();
    });

    expect(toast.error).toHaveBeenCalledWith(i18n.t('login.passkeyNotFound'));
  });

  it('does not classify downstream token-exchange errors as a passkey cancel', async () => {
    mockCompleteSignIn.mockRejectedValue(new Error('upstream request cancelled'));
    const resultRef = await mountNativeAuth();
    await act(async () => {
      await mounted(resultRef).signInWithPasskey();
    });

    expect(toast.error).toHaveBeenCalledWith(i18n.t('login.couldNotCompleteSignIn'));
  });
});

describe('useNativeAuth busy guard', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('ignores a second press while the first provider runs', async () => {
    const settled = Promise.withResolvers<MobileUtsSession | null>();
    mockRequestChallenge.mockResolvedValue(APPLE_CHALLENGE);
    appleMock.isAvailableAsync.mockResolvedValue(true);
    vi.mocked(AppleAuthentication.signInAsync).mockResolvedValue({
      user: 'apple-user',
      state: null,
      fullName: null,
      email: 'person@example.com',
      realUserStatus: 0,
      identityToken: 'apple-id-token',
      authorizationCode: 'apple-code',
    });
    mockCompleteSignIn.mockReturnValue(settled.promise);
    const resultRef = await mountNativeAuth();

    await act(async () => {
      void mounted(resultRef).signInWithApple();
      await Promise.resolve();
    });
    await act(async () => {
      await mounted(resultRef).signInWithPasskey();
    });

    expect(mockRequestChallenge).toHaveBeenCalledTimes(1);
    await act(async () => {
      settled.resolve(SESSION);
      await settled.promise;
    });
  });
});

describe('useNativeAuth email code', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('rejects an empty address with the field copy', async () => {
    const resultRef = await mountNativeAuth();
    let accepted = true;
    await act(async () => {
      accepted = await mounted(resultRef).requestEmailCode('   ');
    });

    expect(accepted).toBe(false);
    expect(mounted(resultRef).emailErrorKey).toBe('login.pleaseEnterEmail');
    expect(mockStartEmailSignIn).not.toHaveBeenCalled();
  });

  it('rejects a malformed address with the validation copy', async () => {
    const resultRef = await mountNativeAuth();
    let accepted = true;
    await act(async () => {
      accepted = await mounted(resultRef).requestEmailCode('not-an-address');
    });

    expect(accepted).toBe(false);
    expect(mounted(resultRef).emailErrorKey).toBe(mapErrorKey('INVALID_REQUEST'));
    expect(mockStartEmailSignIn).not.toHaveBeenCalled();
  });

  it('sends the code to the trimmed, lowercased address', async () => {
    mockStartEmailSignIn.mockResolvedValue({ withCode: true });
    const resultRef = await mountNativeAuth();
    let accepted = false;
    await act(async () => {
      accepted = await mounted(resultRef).requestEmailCode('  Person@Example.com ');
    });

    expect(accepted).toBe(true);
    expect(mockStartEmailSignIn).toHaveBeenCalledWith('person@example.com');
  });

  it('names the emailed link when codes are stopped for the address', async () => {
    mockStartEmailSignIn.mockResolvedValue({ withCode: false });
    const resultRef = await mountNativeAuth();
    let accepted = true;
    await act(async () => {
      accepted = await mounted(resultRef).requestEmailCode('person@example.com');
    });

    expect(accepted).toBe(false);
    expect(mounted(resultRef).emailErrorKey).toBe('authErrors.emailLinkSent');
  });

  it('verifies the code and signs in with the returned session', async () => {
    mockCompleteSignIn.mockResolvedValue(SESSION);
    const resultRef = await mountNativeAuth();
    let result: EmailCodeVerifyResult | undefined = undefined;
    await act(async () => {
      result = await mounted(resultRef).verifyEmailCode('Person@Example.com', '123456');
    });

    expect(mockCompleteSignIn).toHaveBeenCalledWith(
      { method: 'email_otp', email: 'person@example.com', code: '123456' },
      undefined,
      expect.any(AbortSignal)
    );
    expect(authMock.signInWithUtsSession).toHaveBeenCalledWith(SESSION, expect.any(AbortSignal));
    expect(result).toEqual({ ok: true });
  });

  it('refuses a rejected code with the code copy and its options control', async () => {
    mockCompleteSignIn.mockRejectedValue(new MobileUtsError('invalid_code'));
    const resultRef = await mountNativeAuth();
    let result: EmailCodeVerifyResult | undefined = undefined;
    await act(async () => {
      result = await mounted(resultRef).verifyEmailCode('person@example.com', '000000');
    });

    expect(result).toEqual({
      ok: false,
      message: i18n.t('authErrors.invalidCode'),
      recovery: 'options',
    });
    expect(authMock.signInWithUtsSession).not.toHaveBeenCalled();
  });

  it('names a fresh code when the code is exhausted', async () => {
    mockCompleteSignIn.mockRejectedValue(new MobileUtsError('code_locked'));
    const resultRef = await mountNativeAuth();
    let result: EmailCodeVerifyResult | undefined = undefined;
    await act(async () => {
      result = await mounted(resultRef).verifyEmailCode('person@example.com', '000000');
    });

    expect(result).toEqual({ ok: false, message: i18n.t('authErrors.tooManyAttempts') });
  });

  it('names the emailed link, with the options control, when codes are stopped', async () => {
    mockCompleteSignIn.mockRejectedValue(new MobileUtsError('codes_stopped'));
    const resultRef = await mountNativeAuth();
    let result: EmailCodeVerifyResult | undefined = undefined;
    await act(async () => {
      result = await mounted(resultRef).verifyEmailCode('person@example.com', '000000');
    });

    expect(result).toEqual({
      ok: false,
      message: i18n.t('authErrors.emailCodesStopped'),
      recovery: 'options',
      deadEnd: true,
    });
  });

  it.each(['email_unverified', 'method_in_use'] as const)(
    'points an existing account at the methods control (%s) without offering another code',
    async code => {
      mockCompleteSignIn.mockRejectedValue(new MobileUtsError(code));
      const resultRef = await mountNativeAuth();
      let result: EmailCodeVerifyResult | undefined = undefined;
      await act(async () => {
        result = await mounted(resultRef).verifyEmailCode('person@example.com', '123456');
      });

      expect(result).toEqual({
        ok: false,
        message: i18n.t('authErrors.differentOauth'),
        recovery: 'options',
        deadEnd: true,
      });
    }
  );

  it('asks the person to wait when the code route rate-limits', async () => {
    mockCompleteSignIn.mockRejectedValue(new MobileUtsError('rate_limited'));
    const resultRef = await mountNativeAuth();
    let result: EmailCodeVerifyResult | undefined = undefined;
    await act(async () => {
      result = await mounted(resultRef).verifyEmailCode('person@example.com', '123456');
    });

    expect(result).toEqual({ ok: false, message: i18n.t('authErrors.tooManySignInAttempts') });
  });

  it('keeps the refusal copy for a code with no copy of its own', async () => {
    mockCompleteSignIn.mockRejectedValue(new MobileUtsError('temporarily_unavailable'));
    const resultRef = await mountNativeAuth();
    let result: EmailCodeVerifyResult | undefined = undefined;
    await act(async () => {
      result = await mounted(resultRef).verifyEmailCode('person@example.com', '123456');
    });

    expect(result).toEqual({ ok: false, message: i18n.t('login.couldNotCompleteSignIn') });
  });

  it('names the rate limit when sending the code is refused', async () => {
    mockStartEmailSignIn.mockRejectedValue(new MobileUtsError('rate_limited'));
    const resultRef = await mountNativeAuth();
    let accepted = true;
    await act(async () => {
      accepted = await mounted(resultRef).requestEmailCode('person@example.com');
    });

    expect(accepted).toBe(false);
    expect(toast.error).toHaveBeenCalledWith(i18n.t('authErrors.tooManySignInAttempts'));
  });

  it('names a blocked account when the code is refused for it', async () => {
    mockCompleteSignIn.mockRejectedValue(new MobileUtsError('account_blocked'));
    const resultRef = await mountNativeAuth();
    let result: EmailCodeVerifyResult | undefined = undefined;
    await act(async () => {
      result = await mounted(resultRef).verifyEmailCode('person@example.com', '123456');
    });

    expect(result).toEqual({ ok: false, message: i18n.t('authErrors.blocked') });
  });
});

describe('useNativeAuth pending account link', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('stores an inline retryable failure instead of a toast', async () => {
    const onPendingLinkResolved = vi.fn<() => void>();
    mockRequestChallenge.mockResolvedValue(APPLE_CHALLENGE);
    appleMock.isAvailableAsync.mockResolvedValue(true);
    vi.mocked(AppleAuthentication.signInAsync).mockResolvedValue({
      user: 'apple-user',
      state: null,
      fullName: null,
      email: 'person@example.com',
      realUserStatus: 0,
      identityToken: 'apple-id-token',
      authorizationCode: 'apple-code',
    });
    mockCompleteSignIn.mockRejectedValue(new Error('network'));
    const resultRef = await mountNativeAuth({
      pendingLink: PENDING_OFFER,
      onPendingLinkOffer: vi.fn<(offer: PendingLinkOffer) => void>(),
      onPendingLinkResolved,
    });

    await act(async () => {
      await mounted(resultRef).signInWithApple();
    });

    expect(mounted(resultRef).pendingLinkFailure).toEqual({
      message: i18n.t('login.couldNotCompleteSignIn'),
      retryable: true,
    });
    expect(toast.error).not.toHaveBeenCalled();
    expect(onPendingLinkResolved).not.toHaveBeenCalled();
  });

  it('clears the inline failure and reports the resolved link on success', async () => {
    const onPendingLinkResolved = vi.fn<() => void>();
    mockRequestChallenge.mockResolvedValue(APPLE_CHALLENGE);
    appleMock.isAvailableAsync.mockResolvedValue(true);
    vi.mocked(AppleAuthentication.signInAsync).mockResolvedValue({
      user: 'apple-user',
      state: null,
      fullName: null,
      email: 'person@example.com',
      realUserStatus: 0,
      identityToken: 'apple-id-token',
      authorizationCode: 'apple-code',
    });
    mockCompleteSignIn.mockResolvedValue(SESSION);
    const resultRef = await mountNativeAuth({
      pendingLink: PENDING_OFFER,
      onPendingLinkOffer: vi.fn<(offer: PendingLinkOffer) => void>(),
      onPendingLinkResolved,
    });

    await act(async () => {
      await mounted(resultRef).signInWithApple();
    });

    expect(authMock.signInWithUtsSession).toHaveBeenCalled();
    expect(onPendingLinkResolved).toHaveBeenCalled();
    expect(mounted(resultRef).pendingLinkFailure).toBeUndefined();
    expect(announcingToast.success).not.toHaveBeenCalled();
  });
});

describe('device attestation refusal recovery guidance', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('surfaces localized admissionRequired guidance on requestEmailCode when Play Integrity is unavailable or refused', async () => {
    const resultRef = await mountNativeAuth();

    mockStartEmailSignIn.mockRejectedValueOnce(new MobileUtsError('attestation_unavailable'));
    await act(async () => {
      await mounted(resultRef).requestEmailCode('user@example.com');
    });
    expect(toast.error).toHaveBeenLastCalledWith(i18n.t('authErrors.admissionRequired'));

    mockStartEmailSignIn.mockRejectedValueOnce(new MobileUtsError('device_attestation_refused'));
    await act(async () => {
      await mounted(resultRef).requestEmailCode('user@example.com');
    });
    expect(toast.error).toHaveBeenLastCalledWith(i18n.t('authErrors.admissionRequired'));
  });

  it('offers More sign-in options recovery on verifyEmailCode for device attestation refusal', async () => {
    const resultRef = await mountNativeAuth();
    mockCompleteSignIn.mockRejectedValueOnce(new MobileUtsError('device_attestation_refused'));

    let outcome: unknown = undefined;
    await act(async () => {
      outcome = await mounted(resultRef).verifyEmailCode('user@example.com', '123456');
    });
    expect(outcome).toEqual({
      ok: false,
      message: i18n.t('authErrors.admissionRequired'),
      recovery: 'options',
      deadEnd: true,
    });
  });
});
