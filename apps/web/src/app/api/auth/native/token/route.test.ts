import { NextRequest } from 'next/server';
import {
  verifyNativeAppleIdToken,
  verifyNativeGoogleIdToken,
  exchangeNativeGoogleAuthCode,
  NativeIdTokenError,
  NonceStoreUnavailableError,
} from '@/lib/auth/native-id-tokens';
import {
  reserveSignInCode,
  commitSignInCode,
  releaseSignInCode,
  consumeSignInCode,
} from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import { consumeSignInTicket, readSignInTicketWithUserAndSsoAuthority } from '@/lib/auth/passkey';
import { createOrUpdateUser, findUserByEmail, findUserBySignInCodeEmail } from '@/lib/user';
import { generateApiToken } from '@/lib/auth/kilo-token-signing';
import { checkDomainSignInEligibility } from '@/lib/auth/email-signin-eligibility';
import {
  auth_audit_logs,
  kilocode_users,
  user_auth_provider,
  type User,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { eq } from 'drizzle-orm';
import { authAuditEmailHash } from '@/lib/auth/auth-audit';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

// Keep the real NativeIdTokenError class (route.ts uses `instanceof` on it) and only mock
// the verifier functions.
jest.mock('@/lib/auth/native-id-tokens', () => ({
  ...jest.requireActual('@/lib/auth/native-id-tokens'),
  verifyNativeAppleIdToken: jest.fn(),
  verifyNativeGoogleIdToken: jest.fn(),
  exchangeNativeGoogleAuthCode: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/auth/magic-link-tokens');
jest.mock('@/lib/auth/passkey', () => ({
  consumeSignInTicket: jest.fn(),
  readSignInTicketWithUserAndSsoAuthority: jest.fn(),
}));
jest.mock('@/lib/user');
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
jest.mock('@/lib/auth/kilo-token-signing');
jest.mock('@kilocode/web-shared/lib/tokens', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/tokens'),
  readNextAuthSecret: jest.fn(),
}));
jest.mock('@/lib/auth/email-signin-eligibility');
jest.mock('@/lib/auth/native-admission', () => ({
  ...jest.requireActual('@/lib/auth/native-admission'),
  requireAdmissionPayload: jest.fn(),
  verifyAdmissionAsync: jest.fn(),
  persistAttestedKey: jest.fn(),
}));
jest.mock('@/lib/auth/device-sessions');
jest.mock('@/lib/auth/pending-link', () => ({
  createPendingLinkForDifferentOAuth: jest.fn(),
  getPendingLinkMethods: jest.fn(),
  resolvePendingLinkForUser: jest.fn(),
}));
jest.mock('@/lib/auth/native-token-rate-limit', () => ({
  isNativeTokenAddressRateLimited: jest.fn(),
  checkNativeTokenUserRateLimit: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  GOOGLE_CLIENT_ID: 'web-client-id',
  // The audit write runs inline, as it does under the real test config.
  IS_IN_AUTOMATED_TEST: true,
}));
jest.mock('@sentry/nextjs', () => ({
  captureMessage: jest.fn(),
  captureException: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  warnExceptInTest: jest.fn(),
  logExceptInTest: jest.fn(),
  errorExceptInTest: jest.fn(),
  sentryLogger: jest.fn(() => jest.fn()),
}));

// eslint-disable-next-line no-var
var mockPosthogCapture: jest.Mock;
// Jest also runs this factory while it generates the automatic `@/lib/user`
// mock, so reuse one capture mock across calls.
jest.mock('@kilocode/web-shared/lib/posthog', () => {
  mockPosthogCapture ??= jest.fn();
  const capture = mockPosthogCapture;
  return {
    __esModule: true,
    default: jest.fn(() => ({
      capture,
      isFeatureEnabled: jest.fn(),
      getFeatureFlag: jest.fn(),
      debug: jest.fn(),
      alias: jest.fn(),
    })),
  };
});
jest.mock('@/lib/auth/new-sign-in-check', () => ({
  scheduleNewSignInCheck: jest.fn(),
}));

import { POST } from './route';
import {
  requireAdmissionPayload,
  verifyAdmissionAsync,
  persistAttestedKey,
  KeyCollisionError,
  countAdmissionCondition,
  resetAdmissionCountersForTests,
} from '@/lib/auth/native-admission';
import {
  createDeviceSession,
  createDeviceSessionWithAttestedKey,
  createDeviceSessionWithCredentials,
  revokeDeviceSession,
} from '@/lib/auth/device-sessions';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  isNativeTokenAddressRateLimited,
  checkNativeTokenUserRateLimit,
} from '@/lib/auth/native-token-rate-limit';
import { captureException, captureMessage } from '@sentry/nextjs';
import {
  createPendingLinkForDifferentOAuth,
  getPendingLinkMethods,
  resolvePendingLinkForUser,
} from '@/lib/auth/pending-link';
import { scheduleNewSignInCheck } from '@/lib/auth/new-sign-in-check';

const mockWarnExceptInTest = jest.mocked(warnExceptInTest);

/**
 * The admission aggregate flushes on wall-clock window boundaries, so refusal
 * tests pin the clock and force a flush at a later instant.
 */
const now = jest.spyOn(Date, 'now');

/** The aggregate telemetry line the admission module writes once per window. */
type AggregateLine = {
  event: 'native_admission_aggregate';
  metric: string;
  count: number;
  intervalMs: number;
  windowStart: string;
  at: string;
};

/** Aggregate lines written to the warn sink so far, in emission order. */
function aggregateLines(): AggregateLine[] {
  return mockWarnExceptInTest.mock.calls.flatMap(([message]: unknown[]) => {
    const parsed = JSON.parse(String(message)) as { event?: string };
    return parsed.event === 'native_admission_aggregate' ? [parsed as AggregateLine] : [];
  });
}

const mockVerifyNativeAppleIdToken = jest.mocked(verifyNativeAppleIdToken);
const mockVerifyNativeGoogleIdToken = jest.mocked(verifyNativeGoogleIdToken);
const mockExchangeNativeGoogleAuthCode = jest.mocked(exchangeNativeGoogleAuthCode);
const mockReserveSignInCode = jest.mocked(reserveSignInCode);
const mockCommitSignInCode = jest.mocked(commitSignInCode);
const mockReleaseSignInCode = jest.mocked(releaseSignInCode);
const mockConsumeSignInCode = jest.mocked(consumeSignInCode);
const mockConsumeSignInTicket = jest.mocked(consumeSignInTicket);
const mockReadSignInTicketWithUserAndSsoAuthority = jest.mocked(
  readSignInTicketWithUserAndSsoAuthority
);
const mockCreateOrUpdateUser = jest.mocked(createOrUpdateUser);
const mockFindUserByEmail = jest.mocked(findUserByEmail);
const mockFindUserBySignInCodeEmail = jest.mocked(findUserBySignInCodeEmail);
const mockGenerateApiToken = jest.mocked(generateApiToken);
const mockCheckDomainSignInEligibility = jest.mocked(checkDomainSignInEligibility);
const mockRequireAdmissionPayload = jest.mocked(requireAdmissionPayload);
const mockVerifyAdmissionAsync = jest.mocked(verifyAdmissionAsync);
const mockPersistAttestedKey = jest.mocked(persistAttestedKey);
const mockCreateDeviceSession = createDeviceSession as unknown as jest.MockedFunction<
  (params: {
    userId: string;
    userAgent?: string;
    claim?: (tx: DrizzleTransaction) => Promise<unknown>;
  }) => Promise<string | null>
>;
const mockCreateDeviceSessionWithAttestedKey = jest.mocked(createDeviceSessionWithAttestedKey);
const mockCreateDeviceSessionWithCredentials =
  createDeviceSessionWithCredentials as unknown as jest.MockedFunction<
    (params: {
      userId: string;
      userAgent?: string;
      user: User;
      claim?: (tx: DrizzleTransaction) => Promise<unknown>;
    }) => Promise<{
      token: string;
      refreshToken: string;
      expiresIn: number;
      sessionId: string;
    } | null>
  >;
const mockIsNativeTokenAddressRateLimited = jest.mocked(isNativeTokenAddressRateLimited);
const mockIsNativeTokenUserRateLimited = jest.mocked(checkNativeTokenUserRateLimit);
const mockRevokeDeviceSession = jest.mocked(revokeDeviceSession);
const mockCaptureMessage = jest.mocked(captureMessage);
const mockCaptureException = jest.mocked(captureException);
const mockCreatePendingLink = jest.mocked(createPendingLinkForDifferentOAuth);
const mockResolvePendingLink = jest.mocked(resolvePendingLinkForUser);
const mockGetPendingLinkMethods = jest.mocked(getPendingLinkMethods);

const fakeUser = defineTestUser({
  id: 'user-1',
  api_token_pepper: 'pepper',
  google_user_email: 'settled@example.com',
});
const SIGNING_SECRET = 'native-token-fixture-secret';
const mockReadNextAuthSecret = jest.mocked(readNextAuthSecret);

const actualRequireAdmissionPayload = jest.requireActual<{
  requireAdmissionPayload: typeof requireAdmissionPayload;
}>('@/lib/auth/native-admission').requireAdmissionPayload;

/** One live passkey ticket row: read and redeemed by the same request. */
const liveSignInTicket = () => ({
  id: 'ticket-row-1',
  ticket_hash: 'hash',
  kilo_user_id: fakeUser.id,
  expires_at: new Date(Date.now() + 60_000).toISOString(),
  consumed_at: null,
  created_at: new Date().toISOString(),
});

describe('POST /api/auth/native/token', () => {
  const createRequest = (body: unknown) =>
    new NextRequest('http://localhost:3000/api/auth/native/token', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    });

  const createMalformedRequest = () =>
    new NextRequest('http://localhost:3000/api/auth/native/token', {
      method: 'POST',
      body: '{',
      headers: { 'Content-Type': 'application/json' },
    });

  beforeEach(() => {
    jest.clearAllMocks();
    now.mockReturnValue(6_000_000);
    resetAdmissionCountersForTests();
    mockCreateOrUpdateUser.mockResolvedValue({
      success: true,
      user: fakeUser,
      isNew: false,
    } as never);
    mockGenerateApiToken.mockResolvedValue('minted-jwt');
    mockReadNextAuthSecret.mockReset().mockResolvedValue(SIGNING_SECRET);
    mockCreateDeviceSession.mockResolvedValue('session-1');
    mockCheckDomainSignInEligibility.mockResolvedValue({ ok: true, existingUser: false });
    mockFindUserByEmail.mockResolvedValue(undefined);
    mockFindUserBySignInCodeEmail.mockResolvedValue(undefined);
    mockRequireAdmissionPayload.mockReturnValue({
      platform: 'ios',
      kind: 'assertion',
      challenge: 'challenge',
      payload: 'assertion',
      keyId: 'key1',
    });
    mockVerifyAdmissionAsync.mockResolvedValue({ ok: true, platform: 'ios', keyId: 'key1' });
    mockPersistAttestedKey.mockResolvedValue(undefined);
    mockCreateDeviceSessionWithAttestedKey.mockResolvedValue({
      token: 'short-jwt',
      refreshToken: 'refresh-xyz',
      expiresIn: 3600,
      sessionId: 'session-1',
    });
    mockCreateDeviceSessionWithCredentials.mockResolvedValue({
      token: 'session-jwt',
      refreshToken: 'session-refresh',
      expiresIn: 3600,
      sessionId: 'session-1',
    });
    mockReserveSignInCode.mockResolvedValue('ok');
    mockCommitSignInCode.mockResolvedValue(true);
    mockReleaseSignInCode.mockResolvedValue(undefined);
    mockConsumeSignInCode.mockResolvedValue(true);
    mockReadSignInTicketWithUserAndSsoAuthority.mockResolvedValue({
      ticket: liveSignInTicket(),
      user: fakeUser,
      ssoAuthority: undefined,
    });
    mockConsumeSignInTicket.mockResolvedValue(liveSignInTicket());
    mockIsNativeTokenAddressRateLimited.mockResolvedValue(false);
    mockIsNativeTokenUserRateLimited.mockResolvedValue('allowed');
    mockRevokeDeviceSession.mockResolvedValue(true);
    mockCreatePendingLink.mockResolvedValue(null);
    mockResolvePendingLink.mockResolvedValue(undefined);
  });

  describe('apple', () => {
    it('builds args mirroring createAppleAccountInfo, autoLink=true, and mints a token', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });

      const response = await POST(
        createRequest({
          provider: 'apple',
          idToken: 'apple-id-token',
          fullName: 'Jane Doe',
          nonce: 'test-nonce',
          pendingLinkToken: 'pending-secret',
        })
      );
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data).toEqual({ token: 'minted-jwt', created: false });
      expect(mockResolvePendingLink).not.toHaveBeenCalled();
      expect(mockVerifyNativeAppleIdToken).toHaveBeenCalledWith('apple-id-token', 'test-nonce');
      expect(mockCreateOrUpdateUser).toHaveBeenCalledWith(
        expect.objectContaining({
          google_user_email: 'appleuser@example.com',
          google_user_name: 'Jane Doe',
          hosted_domain: '@@apple@@',
          provider: 'apple',
          provider_account_id: 'apple-sub-1',
        }),
        undefined,
        true,
        expect.any(Headers),
        undefined,
        undefined,
        true,
        expect.any(Function),
        { forbidSsoRequiredDomain: true }
      );
      expect(mockCreateDeviceSession).toHaveBeenCalledWith({
        userId: fakeUser.id,
        userAgent: undefined,
        expectedPeppers: {
          webSessionPepper: fakeUser.web_session_pepper,
          apiTokenPepper: fakeUser.api_token_pepper,
        },
      });
      expect(mockGenerateApiToken).toHaveBeenCalledWith(
        fakeUser,
        {
          deviceSessionId: 'session-1',
        },
        { expiresIn: 30 * 24 * 60 * 60, secret: SIGNING_SECRET }
      );
    });

    it('falls back to the email prefix as the name when fullName is not provided', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });

      await POST(
        createRequest({ provider: 'apple', idToken: 'apple-id-token', nonce: 'test-nonce' })
      );

      expect(mockCreateOrUpdateUser).toHaveBeenCalledWith(
        expect.objectContaining({ google_user_name: 'appleuser' }),
        undefined,
        true,
        expect.any(Headers),
        undefined,
        undefined,
        true,
        expect.any(Function),
        { forbidSsoRequiredDomain: true }
      );
    });

    it('returns 401 INVALID_TOKEN when Apple verification throws NativeIdTokenError', async () => {
      mockVerifyNativeAppleIdToken.mockRejectedValue(new NativeIdTokenError('bad token'));

      const response = await POST(
        createRequest({ provider: 'apple', idToken: 'bad-token', nonce: 'test-nonce' })
      );
      const data = await response.json();

      expect(response.status).toBe(401);
      expect(data).toEqual({ error: 'INVALID_TOKEN' });
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('rethrows (500) instead of returning 401 when Apple verification fails with a non-token error (e.g. JWKS fetch/network failure)', async () => {
      mockVerifyNativeAppleIdToken.mockRejectedValue(new Error('network'));

      await expect(
        POST(createRequest({ provider: 'apple', idToken: 'apple-id-token', nonce: 'test-nonce' }))
      ).rejects.toThrow('network');
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('returns 403 SSO_ERROR when the domain requires SSO, without calling createOrUpdateUser', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@sso-required.com',
      });
      mockCheckDomainSignInEligibility.mockResolvedValue({
        ok: false,
        status: 403,
        errorCode: 'SSO_ERROR',
        ssoOrganizationId: 'workos-organization-id',
      });

      const response = await POST(
        createRequest({ provider: 'apple', idToken: 'apple-id-token', nonce: 'test-nonce' })
      );
      const data = await response.json();

      expect(response.status).toBe(403);
      expect(data).toEqual({ error: 'SSO_ERROR', ssoOrganizationId: 'workos-organization-id' });
      expect(mockCheckDomainSignInEligibility).toHaveBeenCalledWith('appleuser@sso-required.com');
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('returns 403 BLOCKED when the domain is blacklisted, without calling createOrUpdateUser', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@blocked.com',
      });
      mockCheckDomainSignInEligibility.mockResolvedValue({
        ok: false,
        status: 403,
        errorCode: 'BLOCKED',
      });

      const response = await POST(
        createRequest({ provider: 'apple', idToken: 'apple-id-token', nonce: 'test-nonce' })
      );
      const data = await response.json();

      expect(response.status).toBe(403);
      expect(data).toEqual({ error: 'BLOCKED' });
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('returns 401 INVALID_TOKEN when the client sends no nonce and the verifier refuses', async () => {
      mockVerifyNativeAppleIdToken.mockRejectedValue(new NativeIdTokenError('Apple nonce missing'));

      const response = await POST(createRequest({ provider: 'apple', idToken: 'apple-id-token' }));

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'INVALID_TOKEN' });
      expect(mockVerifyNativeAppleIdToken).toHaveBeenCalledWith('apple-id-token', undefined);
    });

    it('returns 503 NONCE_STORE_UNAVAILABLE when the nonce record cannot be written', async () => {
      mockVerifyNativeAppleIdToken.mockRejectedValue(
        new NonceStoreUnavailableError('Apple nonce check unavailable')
      );

      const response = await POST(
        createRequest({
          provider: 'apple',
          idToken: 'apple-id-token',
          nonce: 'raw-nonce-from-client',
        })
      );

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'NONCE_STORE_UNAVAILABLE' });
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('revokes the minted session when the token cannot be generated', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });
      mockGenerateApiToken.mockImplementationOnce(async () => {
        throw new Error('mint failed');
      });

      await expect(
        POST(createRequest({ provider: 'apple', idToken: 'apple-id-token' }))
      ).rejects.toThrow('mint failed');

      expect(mockCreateDeviceSession).toHaveBeenCalledTimes(1);
      expect(mockRevokeDeviceSession).toHaveBeenCalledWith('session-1', 'sign_in_not_completed');
    });

    it('propagates the original error when the cleanup revoke fails', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });
      mockGenerateApiToken.mockImplementationOnce(async () => {
        throw new Error('mint failed');
      });
      mockRevokeDeviceSession.mockRejectedValueOnce(new Error('revoke failed'));

      await expect(
        POST(createRequest({ provider: 'apple', idToken: 'apple-id-token' }))
      ).rejects.toThrow('mint failed');

      expect(mockCaptureMessage).toHaveBeenCalledWith('native_token_session_cleanup_failed');
    });
  });

  describe('google', () => {
    it('builds args mirroring createGoogleAccountInfo (using hd) and autoLink=true', async () => {
      mockVerifyNativeGoogleIdToken.mockResolvedValue({
        sub: 'google-sub-1',
        email: 'googleuser@example.com',
        name: 'Google User',
        picture: 'https://example.com/pic.png',
        hd: 'example.com',
      });

      const response = await POST(
        createRequest({
          provider: 'google',
          idToken: 'google-id-token',
          pendingLinkToken: 'pending-secret',
        })
      );
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data).toEqual({ token: 'minted-jwt', created: false });
      expect(mockResolvePendingLink).not.toHaveBeenCalled();
      expect(mockCreateOrUpdateUser).toHaveBeenCalledWith(
        expect.objectContaining({
          google_user_email: 'googleuser@example.com',
          google_user_name: 'Google User',
          google_user_image_url: 'https://example.com/pic.png',
          hosted_domain: 'example.com',
          provider: 'google',
          provider_account_id: 'google-sub-1',
        }),
        undefined,
        true,
        expect.any(Headers),
        undefined,
        undefined,
        true,
        expect.any(Function),
        { forbidSsoRequiredDomain: true }
      );
    });

    it('falls back to non_workspace_google_account hosted_domain and no auto-link when hd is absent', async () => {
      mockVerifyNativeGoogleIdToken.mockResolvedValue({
        sub: 'google-sub-1',
        email: 'googleuser@example.com',
      });

      await POST(createRequest({ provider: 'google', idToken: 'google-id-token' }));

      expect(mockCreateOrUpdateUser).toHaveBeenCalledWith(
        expect.objectContaining({ hosted_domain: '@@personal@@' }),
        undefined,
        false,
        expect.any(Headers),
        undefined,
        undefined,
        true,
        expect.any(Function),
        { forbidSsoRequiredDomain: true }
      );
    });

    it('auto-links a consumer Google account on a Gmail address', async () => {
      mockVerifyNativeGoogleIdToken.mockResolvedValue({
        sub: 'google-sub-1',
        email: 'GoogleUser@gmail.com',
      });

      await POST(createRequest({ provider: 'google', idToken: 'google-id-token' }));

      expect(mockCreateOrUpdateUser.mock.calls[0]?.[2]).toBe(true);
    });

    it('returns 401 INVALID_TOKEN when Google verification throws NativeIdTokenError', async () => {
      mockVerifyNativeGoogleIdToken.mockRejectedValue(new NativeIdTokenError('bad token'));

      const response = await POST(createRequest({ provider: 'google', idToken: 'bad-token' }));
      const data = await response.json();

      expect(response.status).toBe(401);
      expect(data).toEqual({ error: 'INVALID_TOKEN' });
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('rethrows (500) instead of returning 401 when Google verification fails with a non-token error (e.g. network failure)', async () => {
      mockVerifyNativeGoogleIdToken.mockRejectedValue(new Error('network'));

      await expect(
        POST(createRequest({ provider: 'google', idToken: 'google-id-token' }))
      ).rejects.toThrow('network');
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('returns 403 SSO_ERROR when the domain requires SSO, without calling createOrUpdateUser (bypasses forced SSO otherwise)', async () => {
      mockVerifyNativeGoogleIdToken.mockResolvedValue({
        sub: 'google-sub-1',
        email: 'googleuser@sso-required.com',
      });
      mockCheckDomainSignInEligibility.mockResolvedValue({
        ok: false,
        status: 403,
        errorCode: 'SSO_ERROR',
        ssoOrganizationId: 'workos-organization-id',
      });

      const response = await POST(
        createRequest({ provider: 'google', idToken: 'google-id-token' })
      );
      const data = await response.json();

      expect(response.status).toBe(403);
      expect(data).toEqual({ error: 'SSO_ERROR', ssoOrganizationId: 'workos-organization-id' });
      expect(mockCheckDomainSignInEligibility).toHaveBeenCalledWith('googleuser@sso-required.com');
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('returns 403 BLOCKED when the domain is blacklisted, without calling createOrUpdateUser', async () => {
      mockVerifyNativeGoogleIdToken.mockResolvedValue({
        sub: 'google-sub-1',
        email: 'googleuser@blocked.com',
      });
      mockCheckDomainSignInEligibility.mockResolvedValue({
        ok: false,
        status: 403,
        errorCode: 'BLOCKED',
      });

      const response = await POST(
        createRequest({ provider: 'google', idToken: 'google-id-token' })
      );
      const data = await response.json();

      expect(response.status).toBe(403);
      expect(data).toEqual({ error: 'BLOCKED' });
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('happy path: eligible domain still succeeds with 200 { token }', async () => {
      mockVerifyNativeGoogleIdToken.mockResolvedValue({
        sub: 'google-sub-1',
        email: 'googleuser@example.com',
      });

      const response = await POST(
        createRequest({ provider: 'google', idToken: 'google-id-token' })
      );
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data).toEqual({ token: 'minted-jwt', created: false });
      expect(mockCreateOrUpdateUser).toHaveBeenCalled();
    });

    // C12: Google serverAuthCode flow
    it('uses exchangeNativeGoogleAuthCode when serverAuthCode is present', async () => {
      mockExchangeNativeGoogleAuthCode.mockResolvedValue({
        sub: 'google-sub-1',
        email: 'googleuser@example.com',
        name: 'Google User',
        picture: 'https://example.com/pic.png',
        hd: 'example.com',
      });

      const response = await POST(
        createRequest({
          provider: 'google',
          serverAuthCode: 'auth-code-123',
          googleClientId: 'web-client-id',
        })
      );

      expect(response.status).toBe(200);
      expect(mockExchangeNativeGoogleAuthCode).toHaveBeenCalledWith('auth-code-123');
      expect(mockVerifyNativeGoogleIdToken).not.toHaveBeenCalled();
      expect(mockCaptureMessage).not.toHaveBeenCalledWith('native_google_idtoken_legacy_count: 1');
    });

    it('falls back to verifyNativeGoogleIdToken when only idToken is present and counts legacy', async () => {
      mockVerifyNativeGoogleIdToken.mockResolvedValue({
        sub: 'google-sub-1',
        email: 'googleuser@example.com',
      });

      const response = await POST(
        createRequest({ provider: 'google', idToken: 'google-id-token' })
      );

      expect(response.status).toBe(200);
      expect(mockVerifyNativeGoogleIdToken).toHaveBeenCalledWith('google-id-token');
      expect(mockExchangeNativeGoogleAuthCode).not.toHaveBeenCalled();
      expect(mockCaptureMessage).toHaveBeenCalledWith('native_google_idtoken_legacy_count: 1');
    });

    it('returns 400 INVALID_REQUEST when neither serverAuthCode nor idToken is provided', async () => {
      const response = await POST(createRequest({ provider: 'google' }));
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data).toEqual({ error: 'INVALID_REQUEST' });
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('returns 401 INVALID_TOKEN when serverAuthCode exchange fails with NativeIdTokenError', async () => {
      mockExchangeNativeGoogleAuthCode.mockRejectedValue(new NativeIdTokenError('exchange failed'));

      const response = await POST(
        createRequest({
          provider: 'google',
          serverAuthCode: 'replayed-code',
          googleClientId: 'web-client-id',
        })
      );
      const data = await response.json();

      expect(response.status).toBe(401);
      expect(data).toEqual({ error: 'INVALID_TOKEN' });
    });

    it('rethrows (500) when serverAuthCode exchange fails with a non-token error (network failure)', async () => {
      const networkError = new Error('connect ETIMEDOUT');
      mockExchangeNativeGoogleAuthCode.mockRejectedValue(networkError);

      await expect(
        POST(
          createRequest({
            provider: 'google',
            serverAuthCode: 'auth-code',
            googleClientId: 'web-client-id',
          })
        )
      ).rejects.toBe(networkError);
    });

    it('rejects a serverAuthCode from a different mobile web client', async () => {
      const response = await POST(
        createRequest({
          provider: 'google',
          serverAuthCode: 'auth-code',
          googleClientId: 'wrong-client-id',
        })
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'INVALID_REQUEST' });
      expect(mockExchangeNativeGoogleAuthCode).not.toHaveBeenCalled();
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });
  });

  describe('email', () => {
    it('reserves while the account lookup is pending, then answers an invalid code before a lookup fault', async () => {
      const started = Promise.withResolvers<void>();
      const lookup = Promise.withResolvers<User | undefined>();
      mockReserveSignInCode.mockResolvedValueOnce('invalid');
      mockFindUserBySignInCodeEmail.mockImplementationOnce(() => {
        started.resolve();
        return lookup.promise;
      });
      const result = POST(
        createRequest({ provider: 'email', email: 'emailuser@example.com', code: '123456' })
      );
      void result.catch(() => undefined);
      await started.promise;
      try {
        expect(mockReserveSignInCode).toHaveBeenCalledTimes(1);
        expect(mockCheckDomainSignInEligibility).not.toHaveBeenCalled();
      } finally {
        lookup.reject(new Error('lookup unavailable'));
      }
      const response = await result;
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'INVALID_CODE' });
      expect(mockReleaseSignInCode).not.toHaveBeenCalled();
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('releases a valid reservation if the overlapping account lookup fails', async () => {
      const email = 'emailuser@example.com';
      const code = '123456';
      mockFindUserBySignInCodeEmail.mockRejectedValueOnce(new Error('lookup unavailable'));
      await expect(POST(createRequest({ provider: 'email', email, code }))).rejects.toThrow(
        'lookup unavailable'
      );
      expect(mockReleaseSignInCode).toHaveBeenCalledWith(email, code, undefined);
      expect(mockCommitSignInCode).not.toHaveBeenCalled();
    });

    it('reserves, settles, commits, and mints a token', async () => {
      const response = await POST(
        createRequest({ provider: 'email', email: 'emailuser@example.com', code: '123456' })
      );
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data).toEqual({ token: 'minted-jwt', created: false });
      expect(mockReserveSignInCode).toHaveBeenCalledWith(
        'emailuser@example.com',
        '123456',
        undefined
      );
      expect(mockCommitSignInCode).toHaveBeenCalledWith(
        'emailuser@example.com',
        '123456',
        undefined
      );
      expect(mockCreateOrUpdateUser).toHaveBeenCalledWith(
        expect.objectContaining({
          google_user_email: 'emailuser@example.com',
          google_user_name: 'emailuser',
          hosted_domain: 'example.com',
          provider: 'email',
          provider_account_id: 'emailuser@example.com',
        }),
        undefined,
        true,
        expect.any(Headers),
        undefined,
        undefined,
        true,
        expect.any(Function),
        { forbidSsoRequiredDomain: true }
      );
      expect(mockCheckDomainSignInEligibility).toHaveBeenCalledWith('emailuser@example.com');
      expect(mockReleaseSignInCode).not.toHaveBeenCalled();
      expect(mockConsumeSignInCode).not.toHaveBeenCalled();
    });

    it('passes challengeId through to reserve/commit when the client sends it', async () => {
      const challengeId = 'c0000000-0000-4000-8000-000000000001';
      const response = await POST(
        createRequest({
          provider: 'email',
          email: 'emailuser@example.com',
          code: '123456',
          challengeId,
        })
      );
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data).toEqual({ token: 'minted-jwt', created: false });
      expect(mockReserveSignInCode).toHaveBeenCalledWith(
        'emailuser@example.com',
        '123456',
        challengeId
      );
      expect(mockCommitSignInCode).toHaveBeenCalledWith(
        'emailuser@example.com',
        '123456',
        challengeId
      );
    });

    it('rechecks domain eligibility when redeeming an issued code', async () => {
      mockCheckDomainSignInEligibility.mockResolvedValue({
        ok: false,
        status: 403,
        errorCode: 'SSO_ERROR',
        ssoOrganizationId: 'workos-organization-id',
      });

      const response = await POST(
        createRequest({ provider: 'email', email: 'user@sso-required.com', code: '123456' })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: 'SSO_ERROR',
        ssoOrganizationId: 'workos-organization-id',
      });
      expect(mockReleaseSignInCode).toHaveBeenCalled();
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('lowercases the client-supplied email before building args (does not trust client casing)', async () => {
      await POST(
        createRequest({ provider: 'email', email: 'EmailUser@Example.com', code: '123456' })
      );

      expect(mockCreateOrUpdateUser).toHaveBeenCalledWith(
        expect.objectContaining({
          google_user_email: 'emailuser@example.com',
          google_user_name: 'emailuser',
          hosted_domain: 'example.com',
          provider_account_id: 'emailuser@example.com',
        }),
        undefined,
        true,
        expect.any(Headers),
        undefined,
        undefined,
        true,
        expect.any(Function),
        { forbidSsoRequiredDomain: true }
      );
    });

    it('resolves the account for the delivered address, not for an alias of another address', async () => {
      await POST(
        createRequest({
          provider: 'email',
          email: 'victim+tag@example.com',
          code: '123456',
        })
      );

      expect(mockFindUserBySignInCodeEmail).toHaveBeenCalledWith('victim+tag@example.com');
      expect(mockCreateOrUpdateUser).toHaveBeenCalledWith(
        expect.objectContaining({
          google_user_email: 'victim+tag@example.com',
          google_user_name: 'victim+tag',
          provider: 'email',
          provider_account_id: 'victim+tag@example.com',
        }),
        undefined,
        true,
        expect.any(Headers),
        undefined,
        undefined,
        true,
        expect.any(Function),
        { forbidSsoRequiredDomain: true }
      );
    });

    it('returns 401 INVALID_CODE when the code is invalid, without calling createOrUpdateUser', async () => {
      mockReserveSignInCode.mockResolvedValue('invalid');

      const response = await POST(
        createRequest({ provider: 'email', email: 'emailuser@example.com', code: '000000' })
      );
      const data = await response.json();

      expect(response.status).toBe(401);
      expect(data).toEqual({ error: 'INVALID_CODE' });
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('returns 401 INVALID_CODE when verification rejects an undelivered challenge guess', async () => {
      mockReserveSignInCode.mockResolvedValue('invalid');

      const response = await POST(
        createRequest({
          provider: 'email',
          email: 'blocked@example.com',
          code: '123456',
          challengeId: 'a0000000-0000-4000-8000-000000000999',
        })
      );

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'INVALID_CODE' });
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('returns 429 TOO_MANY_ATTEMPTS when the attempt budget is exhausted', async () => {
      mockReserveSignInCode.mockResolvedValue('too_many_attempts');

      const response = await POST(
        createRequest({ provider: 'email', email: 'emailuser@example.com', code: '000000' })
      );
      const data = await response.json();

      expect(response.status).toBe(429);
      expect(data).toEqual({ error: 'TOO_MANY_ATTEMPTS' });
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('returns 425 CODE_IN_PROGRESS when another request holds the reservation', async () => {
      mockReserveSignInCode.mockResolvedValue('in_progress');

      const response = await POST(
        createRequest({ provider: 'email', email: 'emailuser@example.com', code: '123456' })
      );
      const data = await response.json();

      expect(response.status).toBe(425);
      expect(data).toEqual({ error: 'CODE_IN_PROGRESS' });
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('releases the reservation when createOrUpdateUser fails', async () => {
      mockCreateOrUpdateUser.mockResolvedValue({ success: false, error: 'BLOCKED' } as never);

      const response = await POST(
        createRequest({ provider: 'email', email: 'emailuser@example.com', code: '123456' })
      );

      expect(response.status).toBe(403);
      expect(mockReleaseSignInCode).toHaveBeenCalled();
    });

    it('keeps the refusal when releasing the reservation fails', async () => {
      mockCreateOrUpdateUser.mockResolvedValue({ success: false, error: 'BLOCKED' } as never);
      mockReleaseSignInCode.mockRejectedValueOnce(new Error('release failed'));

      const response = await POST(
        createRequest({ provider: 'email', email: 'emailuser@example.com', code: '123456' })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'BLOCKED' });
      expect(mockCaptureMessage).toHaveBeenCalledWith('native_token_reservation_release_failed');
    });

    it('returns 403 SIGNUP-STEP-UP with the methods and releases the reservation', async () => {
      mockCreateOrUpdateUser.mockResolvedValue({
        success: false,
        error: 'SIGNUP-STEP-UP',
        methods: ['google', 'apple'],
      });

      const response = await POST(
        createRequest({ provider: 'email', email: 'emailuser@example.com', code: '123456' })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: 'SIGNUP-STEP-UP',
        methods: ['google', 'apple'],
      });
      expect(mockReleaseSignInCode).toHaveBeenCalled();
      expect(mockCommitSignInCode).not.toHaveBeenCalled();
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
    });

    it('presents a disabled email signup as the step-up shipped apps understand', async () => {
      mockCreateOrUpdateUser.mockResolvedValue({ success: false, error: 'EMAIL-SIGNUP-DISABLED' });

      const response = await POST(
        createRequest({ provider: 'email', email: 'emailuser@example.com', code: '123456' })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: 'SIGNUP-STEP-UP',
        methods: ['google', 'apple'],
      });
      expect(mockReleaseSignInCode).toHaveBeenCalled();
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
    });

    it('returns the pending link object on an eligible DIFFERENT-OAUTH', async () => {
      mockCreateOrUpdateUser.mockResolvedValue({
        success: false,
        error: 'DIFFERENT-OAUTH',
        targetUserId: 'user-1',
        accountHasVerifiedPrimaryAddress: true,
        providerAlreadyPresent: false,
      } as never);
      mockCreatePendingLink.mockResolvedValue({
        secret: 'pending-secret',
        pendingLink: {
          id: 'pending-1',
          kilo_user_id: 'user-1',
          provider: 'email',
          email: 'pending@example.com',
          email_code_allowed: true,
          expires_at: '2026-01-01T00:15:00.000Z',
        },
      } as never);
      mockGetPendingLinkMethods.mockResolvedValue(['google']);

      const response = await POST(
        createRequest({ provider: 'email', email: 'pending@example.com', code: '123456' })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: 'DIFFERENT-OAUTH',
        pendingLink: {
          token: 'pending-secret',
          provider: 'email',
          email: 'pending@example.com',
          methods: ['google'],
          emailCode: true,
          expiresAt: '2026-01-01T00:15:00.000Z',
        },
      });
      expect(mockGetPendingLinkMethods).toHaveBeenCalledWith('user-1', 'email');
    });

    it('adds the pending link result to a successful sign-in that carried a token', async () => {
      mockResolvePendingLink.mockResolvedValue({
        status: 'linked',
        provider: 'github',
      } as never);

      const response = await POST(
        createRequest({
          provider: 'email',
          email: 'linked@example.com',
          code: '123456',
          pendingLinkToken: 'pending-secret',
        })
      );
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.pendingLink).toEqual({ status: 'linked', provider: 'github' });
      expect(mockResolvePendingLink).toHaveBeenCalledWith('pending-secret', fakeUser.id);
    });

    it('releases the code on DIFFERENT-OAUTH settlement failure so retry succeeds', async () => {
      mockCreateOrUpdateUser.mockResolvedValue({
        success: false,
        error: 'DIFFERENT-OAUTH',
      } as never);

      const response = await POST(
        createRequest({
          provider: 'email',
          email: 'different-oauth@example.com',
          code: '123456',
        })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'DIFFERENT-OAUTH' });
      expect(mockReleaseSignInCode).toHaveBeenCalled();
      // The code was released, not consumed — no commit or consume occurred.
      expect(mockCommitSignInCode).not.toHaveBeenCalled();
      expect(mockConsumeSignInCode).not.toHaveBeenCalled();
    });

    it.each([
      { error: 'DIFFERENT-OAUTH' as const, status: 403 },
      { error: 'SIGNUP-UNAVAILABLE' as const, status: 503 },
    ])('retry after $error reserves and settles the same code', async ({ error, status }) => {
      mockCreateOrUpdateUser
        .mockResolvedValueOnce({
          success: false,
          error,
        } as never)
        // Second call falls back to the beforeEach success default.
        .mockResolvedValueOnce({
          success: true,
          user: fakeUser,
          isNew: false,
        } as never);

      const email = 'retry-oauth@example.com';
      const code = '654321';

      const first = await POST(createRequest({ provider: 'email', email, code }));
      expect(first.status).toBe(status);
      expect(await first.json()).toEqual({ error });
      expect(mockReleaseSignInCode).toHaveBeenCalledWith(email, code, undefined);
      expect(mockCommitSignInCode).not.toHaveBeenCalled();
      expect(mockConsumeSignInCode).not.toHaveBeenCalled();

      // Second attempt: code was released, re-reserve succeeds, settle works.
      const second = await POST(createRequest({ provider: 'email', email, code }));
      expect(second.status).toBe(200);
      expect(await second.json()).toEqual({ token: 'minted-jwt', created: false });

      // One account minted across both attempts.
      expect(mockCreateOrUpdateUser).toHaveBeenCalledTimes(2);
      expect(mockGenerateApiToken).toHaveBeenCalledTimes(1);
      expect(mockCommitSignInCode).toHaveBeenCalledTimes(1);
      expect(mockCommitSignInCode).toHaveBeenCalledWith(email, code, undefined);
      // releaseSignInCode was only called once (on the first failure).
      expect(mockReleaseSignInCode).toHaveBeenCalledTimes(1);
    });

    it('uses the same email sign-in after a subsequent attempt', async () => {
      mockCreateDeviceSession
        .mockRejectedValueOnce(new Error('temporary'))
        .mockResolvedValueOnce('session-retry');

      const email = 'session-retry@example.com';
      const code = '246810';

      await expect(POST(createRequest({ provider: 'email', email, code }))).rejects.toThrow(
        'temporary'
      );

      // Retry the same sign-in after session-bound credential preparation.
      expect(mockCommitSignInCode).not.toHaveBeenCalled();
      expect(mockConsumeSignInCode).not.toHaveBeenCalled();
      expect(mockReleaseSignInCode).toHaveBeenCalledWith(email, code, undefined);
      expect(mockGenerateApiToken).not.toHaveBeenCalled();

      const retry = await POST(createRequest({ provider: 'email', email, code }));

      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ token: 'minted-jwt', created: false });
      expect(mockCommitSignInCode).toHaveBeenCalledWith(email, code, undefined);
      expect(mockGenerateApiToken).toHaveBeenCalledWith(
        fakeUser,
        {
          deviceSessionId: 'session-retry',
        },
        { expiresIn: 30 * 24 * 60 * 60, secret: SIGNING_SECRET }
      );
    });

    it('releases the reservation on an unexpected error', async () => {
      mockCreateOrUpdateUser.mockRejectedValue(new Error('DB crash'));

      await expect(
        POST(createRequest({ provider: 'email', email: 'emailuser@example.com', code: '123456' }))
      ).rejects.toThrow('DB crash');
      expect(mockReleaseSignInCode).toHaveBeenCalled();
    });

    it('unconditionally consumes the code when the reservation lapsed mid-settlement', async () => {
      mockCommitSignInCode.mockResolvedValue(false);

      const response = await POST(
        createRequest({ provider: 'email', email: 'emailuser@example.com', code: '123456' })
      );

      expect(response.status).toBe(200);
      expect(mockConsumeSignInCode).toHaveBeenCalledWith(
        'emailuser@example.com',
        '123456',
        undefined
      );
      expect(mockCaptureMessage).toHaveBeenCalledWith('native_token_code_reservation_lapsed');
    });

    it('returns 401 INVALID_CODE when lapse-consume fails (another request already consumed the code)', async () => {
      mockCommitSignInCode.mockResolvedValue(false);
      mockConsumeSignInCode.mockResolvedValue(false);

      const response = await POST(
        createRequest({ provider: 'email', email: 'emailuser@example.com', code: '123456' })
      );

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'INVALID_CODE' });
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
      expect(mockReleaseSignInCode).not.toHaveBeenCalled();
      // The prepared session is not left usable for a request that delivers nothing.
      expect(mockRevokeDeviceSession).toHaveBeenCalledWith('session-1', 'sign_in_not_completed');
    });

    it('revokes the prepared session when the code confirmation throws', async () => {
      mockCommitSignInCode.mockRejectedValue(new Error('commit failed'));

      const email = 'commit-failed@example.com';
      const code = '135790';

      await expect(POST(createRequest({ provider: 'email', email, code }))).rejects.toThrow(
        'commit failed'
      );

      expect(mockReleaseSignInCode).toHaveBeenCalledWith(email, code, undefined);
      expect(mockRevokeDeviceSession).toHaveBeenCalledWith('session-1', 'sign_in_not_completed');
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
    });

    it('reservation-lapse full-flow produces one account and one device session', async () => {
      mockCommitSignInCode.mockResolvedValue(false);
      mockConsumeSignInCode.mockResolvedValue(true);
      mockCreateDeviceSessionWithAttestedKey.mockResolvedValue({
        token: 'short-jwt',
        refreshToken: 'refresh-xyz',
        expiresIn: 3600,
        sessionId: 'session-lapse-1',
      });

      const response = await POST(
        createRequest({
          provider: 'email',
          email: 'lapse@example.com',
          code: '123456',
          supportsRefresh: true,
        })
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        token: 'short-jwt',
        refreshToken: 'refresh-xyz',
        expiresIn: 3600,
        created: false,
      });

      // One account, one session, no legacy token.
      expect(mockCreateOrUpdateUser).toHaveBeenCalledTimes(1);
      expect(mockCreateDeviceSessionWithAttestedKey).toHaveBeenCalledTimes(1);
      expect(mockCreateDeviceSession).not.toHaveBeenCalled();
      expect(mockConsumeSignInCode).toHaveBeenCalledWith('lapse@example.com', '123456', undefined);
      expect(mockCaptureMessage).toHaveBeenCalledWith('native_token_code_reservation_lapsed');
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
      expect(mockReleaseSignInCode).not.toHaveBeenCalled();
    });

    it('concurrent submissions produce exactly one settlement and one credential', async () => {
      // First call gets the reservation; second gets IN_PROGRESS.
      mockReserveSignInCode.mockResolvedValueOnce('ok').mockResolvedValueOnce('in_progress');
      mockCommitSignInCode.mockResolvedValue(true);

      const req = (code: string) =>
        createRequest({
          provider: 'email',
          email: 'concurrent@example.com',
          code,
        });

      const [resA, resB] = await Promise.all([POST(req('654321')), POST(req('654321'))]);

      const [statusA, statusB] = [resA.status, resB.status].toSorted();
      expect([statusA, statusB]).toEqual([200, 425]);

      // Only one createOrUpdateUser and one credential.
      expect(mockCreateOrUpdateUser).toHaveBeenCalledTimes(1);
      expect(mockGenerateApiToken).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    { error: 'BLOCKED' as const, status: 403 },
    { error: 'SIGNUP-UNAVAILABLE' as const, status: 503 },
  ])('returns $status for $error without credentials', async ({ error, status }) => {
    mockVerifyNativeGoogleIdToken.mockResolvedValue({
      sub: 'google-sub-1',
      email: 'googleuser@example.com',
    });
    mockCreateOrUpdateUser.mockResolvedValue({ success: false, error });

    const response = await POST(createRequest({ provider: 'google', idToken: 'google-id-token' }));
    const data = await response.json();

    expect(response.status).toBe(status);
    expect(data).toEqual({ error });
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  });

  it('returns 403 SIGNUP-STEP-UP with the methods for a Google signup without credentials', async () => {
    mockVerifyNativeGoogleIdToken.mockResolvedValue({
      sub: 'google-sub-1',
      email: 'googleuser@example.com',
    });
    mockCreateOrUpdateUser.mockResolvedValue({
      success: false,
      error: 'SIGNUP-STEP-UP',
      methods: ['apple'],
    });

    const response = await POST(createRequest({ provider: 'google', idToken: 'google-id-token' }));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'SIGNUP-STEP-UP', methods: ['apple'] });
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
    expect(mockCreateDeviceSession).not.toHaveBeenCalled();
  });

  it('does not mint a token for an individually blocked user', async () => {
    mockVerifyNativeGoogleIdToken.mockResolvedValue({
      sub: 'google-sub-1',
      email: 'googleuser@example.com',
    });
    mockCreateOrUpdateUser.mockResolvedValue({
      success: true,
      user: { ...fakeUser, blocked_reason: 'manual block' },
      isNew: false,
    } as never);

    const response = await POST(createRequest({ provider: 'google', idToken: 'google-id-token' }));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'BLOCKED' });
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  });

  it('starts the signing secret read after admission and reuses it at legacy issuance', async () => {
    const secret = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    mockReadNextAuthSecret.mockReturnValueOnce(secret.promise);
    mockVerifyNativeGoogleIdToken.mockImplementationOnce(async () => {
      started.resolve();
      return { sub: 'google-sub-prefetch', email: 'provider@example.com' };
    });
    const result = POST(createRequest({ provider: 'google', idToken: 'google-id-token' }));
    await started.promise;
    try {
      expect(mockReadNextAuthSecret).toHaveBeenCalledTimes(1);
      expect(mockVerifyAdmissionAsync.mock.invocationCallOrder[0]).toBeLessThan(
        mockReadNextAuthSecret.mock.invocationCallOrder[0]
      );
      expect(mockReadNextAuthSecret.mock.invocationCallOrder[0]).toBeLessThan(
        mockVerifyNativeGoogleIdToken.mock.invocationCallOrder[0]
      );
    } finally {
      secret.resolve('prefetched-signing-secret');
    }
    await expect(result).resolves.toMatchObject({ status: 200 });
    expect(mockGenerateApiToken).toHaveBeenCalledWith(
      fakeUser,
      { deviceSessionId: 'session-1' },
      { expiresIn: 30 * 24 * 60 * 60, secret: 'prefetched-signing-secret' }
    );
  });

  it('does not replace a provider refusal with the speculative signer fault', async () => {
    mockReadNextAuthSecret.mockRejectedValueOnce(new Error('signer unavailable'));
    mockVerifyNativeGoogleIdToken.mockRejectedValueOnce(new NativeIdTokenError('bad token'));
    const response = await POST(createRequest({ provider: 'google', idToken: 'google-id-token' }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'INVALID_TOKEN' });
    expect(mockCreateDeviceSession).not.toHaveBeenCalled();
  });

  it('surfaces the prefetched signer fault only on issuance and revokes the prepared session', async () => {
    mockReadNextAuthSecret.mockRejectedValueOnce(new Error('signer unavailable'));
    mockVerifyNativeGoogleIdToken.mockResolvedValueOnce({
      sub: 'google-sub-secret-failure',
      email: 'provider@example.com',
    });
    await expect(
      POST(createRequest({ provider: 'google', idToken: 'google-id-token' }))
    ).rejects.toThrow('signer unavailable');
    expect(mockRevokeDeviceSession).toHaveBeenCalledWith('session-1', 'sign_in_not_completed');
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  });

  it('refuses with SSO_ERROR when the domain becomes mandatory SSO during settlement', async () => {
    mockVerifyNativeGoogleIdToken.mockResolvedValueOnce({
      sub: 'google-sub-eligible',
      email: 'ELIGIBLE@example.com',
    });
    mockCreateOrUpdateUser.mockResolvedValueOnce({
      success: true,
      user: { ...fakeUser, google_user_email: 'eligible@example.com' },
      isNew: true,
    });
    // The pre-settlement check passes; the fresh post-settlement check against
    // live DB state finds the domain now requires SSO.
    mockCheckDomainSignInEligibility
      .mockResolvedValueOnce({ ok: true, existingUser: false })
      .mockResolvedValueOnce({
        ok: false,
        status: 403,
        errorCode: 'SSO_ERROR',
        ssoOrganizationId: 'workos-organization-id',
      });
    const response = await POST(createRequest({ provider: 'google', idToken: 'google-id-token' }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'SSO_ERROR',
      ssoOrganizationId: 'workos-organization-id',
    });
    expect(mockCheckDomainSignInEligibility).toHaveBeenCalledTimes(2);
    expect(mockCheckDomainSignInEligibility).toHaveBeenLastCalledWith('eligible@example.com', {
      knownExistingUser: { google_user_email: 'eligible@example.com' },
    });
    expect(mockIsNativeTokenUserRateLimited).not.toHaveBeenCalled();
    expect(mockCreateDeviceSession).not.toHaveBeenCalled();
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  });

  it('checks the resolved account email before minting a token', async () => {
    mockVerifyNativeGoogleIdToken.mockResolvedValue({
      sub: 'google-sub-1',
      email: 'personal@gmail.com',
    });
    mockCreateOrUpdateUser.mockResolvedValue({
      success: true,
      user: { ...fakeUser, google_user_email: 'user@sso-required.com' },
      isNew: false,
    } as never);
    mockCheckDomainSignInEligibility
      .mockResolvedValueOnce({ ok: true, existingUser: false })
      .mockResolvedValueOnce({
        ok: false,
        status: 403,
        errorCode: 'SSO_ERROR',
        ssoOrganizationId: 'workos-organization-id',
      });

    const response = await POST(createRequest({ provider: 'google', idToken: 'google-id-token' }));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'SSO_ERROR',
      ssoOrganizationId: 'workos-organization-id',
    });
    expect(mockCheckDomainSignInEligibility).toHaveBeenLastCalledWith('user@sso-required.com', {
      knownExistingUser: { google_user_email: 'user@sso-required.com' },
    });
    expect(mockIsNativeTokenUserRateLimited).not.toHaveBeenCalled();
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
    const lastOptions = mockCheckDomainSignInEligibility.mock.calls.at(-1)?.[1];
    expect(lastOptions).not.toHaveProperty('preloadedSsoAuthority');
  });

  it('reuses the settlement-verified SSO authority for the post-settlement check', async () => {
    const verifiedSsoAuthority = { status: 'not_required' as const, domain: 'example.com' };
    mockVerifyNativeGoogleIdToken.mockResolvedValue({
      sub: 'google-sub-1',
      email: 'user@example.com',
    });
    mockCreateOrUpdateUser.mockResolvedValueOnce({
      success: true,
      user: fakeUser,
      isNew: false,
      verifiedSsoAuthority,
    } as never);

    const response = await POST(createRequest({ provider: 'google', idToken: 'google-id-token' }));

    expect(response.status).toBe(200);
    expect(mockCheckDomainSignInEligibility).toHaveBeenLastCalledWith(fakeUser.google_user_email, {
      knownExistingUser: { google_user_email: fakeUser.google_user_email },
      preloadedSsoAuthority: verifiedSsoAuthority,
    });
  });

  it('refuses eligibility before persisting a device session, refresh token, or attested key (apple/google)', async () => {
    mockVerifyNativeGoogleIdToken.mockResolvedValue({
      sub: 'google-sub-1',
      email: 'googleuser@example.com',
    });
    mockCreateOrUpdateUser.mockResolvedValue({
      success: true,
      user: { ...fakeUser, google_user_email: 'user@sso-required.com' },
      isNew: false,
    } as never);
    mockCheckDomainSignInEligibility
      .mockResolvedValueOnce({ ok: true, existingUser: false })
      .mockResolvedValueOnce({
        ok: false,
        status: 403,
        errorCode: 'SSO_ERROR',
        ssoOrganizationId: 'workos-organization-id',
      });
    mockVerifyAdmissionAsync.mockResolvedValue({
      ok: true,
      platform: 'ios',
      keyId: 'key1',
      publicKey: 'base64pubkey',
    });

    const response = await POST(
      createRequest({
        provider: 'google',
        idToken: 'google-id-token',
        supportsRefresh: true,
        admission: {},
      })
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'SSO_ERROR',
      ssoOrganizationId: 'workos-organization-id',
    });
    // No credential-bearing side effects may run before the refusal.
    expect(mockCreateDeviceSessionWithAttestedKey).not.toHaveBeenCalled();
    expect(mockPersistAttestedKey).not.toHaveBeenCalled();
    expect(mockCreateDeviceSession).not.toHaveBeenCalled();
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  });

  it('checks a linked provider account primary email before user sync', async () => {
    const linkedUserId = `linked-${crypto.randomUUID()}`;
    const linkedEmail = `linked-${crypto.randomUUID()}@sso-required.com`;
    const providerSub = `google-sub-${crypto.randomUUID()}`;
    await db.insert(kilocode_users).values({
      id: linkedUserId,
      google_user_email: linkedEmail,
      google_user_name: 'Linked User',
      google_user_image_url: '',
      stripe_customer_id: 'cus_test',
    });
    await db.insert(user_auth_provider).values({
      kilo_user_id: linkedUserId,
      provider: 'google',
      provider_account_id: providerSub,
      email: linkedEmail,
      avatar_url: '',
    });

    try {
      mockVerifyNativeGoogleIdToken.mockResolvedValue({
        sub: providerSub,
        email: 'personal@gmail.com',
      });
      mockCheckDomainSignInEligibility
        .mockResolvedValueOnce({ ok: true, existingUser: false })
        .mockResolvedValueOnce({
          ok: false,
          status: 403,
          errorCode: 'SSO_ERROR',
          ssoOrganizationId: 'workos-organization-id',
        });

      const response = await POST(
        createRequest({ provider: 'google', idToken: 'google-id-token' })
      );

      expect(response.status).toBe(403);
      expect(mockCheckDomainSignInEligibility).toHaveBeenLastCalledWith(linkedEmail, {
        knownExistingUser: { google_user_email: linkedEmail },
      });
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    } finally {
      await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, linkedUserId));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, linkedUserId));
    }
  });

  it('returns 400 for an invalid body (unknown provider)', async () => {
    const response = await POST(createRequest({ provider: 'bogus' }));

    expect(response.status).toBe(400);
    expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
  });

  it('returns 400 when required fields are missing', async () => {
    const response = await POST(createRequest({ provider: 'email', email: 'no-code@example.com' }));

    expect(response.status).toBe(400);
  });

  it('returns 400 when the request body is malformed JSON', async () => {
    const response = await POST(createMalformedRequest());

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'INVALID_REQUEST' });
  });

  describe('admission', () => {
    it.each([
      { provider: 'email', email: 'new@example.com', code: '123456' },
      { provider: 'apple', idToken: 'apple-id-token' },
      { provider: 'google', idToken: 'google-id-token' },
      { provider: 'passkey', ticket: 'ticket-1' },
    ])('applies the admission contract to $provider requests', async body => {
      mockRequireAdmissionPayload.mockImplementation(actualRequireAdmissionPayload);

      const response = await POST(createRequest(body));

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
      expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
      expect(mockCommitSignInCode).not.toHaveBeenCalled();
      expect(mockConsumeSignInTicket).not.toHaveBeenCalled();
      if (body.provider === 'email') {
        expect(mockReserveSignInCode).not.toHaveBeenCalled();
        expect(mockReleaseSignInCode).not.toHaveBeenCalled();
      }
      if (body.provider === 'apple') expect(mockVerifyNativeAppleIdToken).not.toHaveBeenCalled();
      if (body.provider === 'google') expect(mockVerifyNativeGoogleIdToken).not.toHaveBeenCalled();
    });

    it('refuses a failed Android verdict after verifying the code and releases the reservation', async () => {
      mockRequireAdmissionPayload.mockReturnValue({
        platform: 'android',
        kind: 'assertion',
        challenge: 'challenge',
        payload: 'integrity-token',
      });
      mockVerifyAdmissionAsync.mockResolvedValue({
        ok: false,
        errorCode: 'ADMISSION_REQUIRED',
        detail: {
          reason: 'integrity_device_not_recognized',
          source: 'play_integrity',
          proofPlatform: 'android',
          proofKind: 'assertion',
        },
      });

      const response = await POST(
        createRequest({
          provider: 'email',
          email: 'new@example.com',
          code: '123456',
          admission: { platform: 'android' },
        })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
      expect(mockReserveSignInCode).toHaveBeenCalledTimes(1);
      expect(mockVerifyAdmissionAsync).toHaveBeenCalledTimes(1);
      expect(mockVerifyAdmissionAsync).toHaveBeenCalledWith(
        expect.objectContaining({ platform: 'android' }),
        { budgetTier: 'verified' }
      );
      expect(mockReserveSignInCode.mock.invocationCallOrder[0]).toBeLessThan(
        mockVerifyAdmissionAsync.mock.invocationCallOrder[0]
      );
      expect(mockCommitSignInCode).not.toHaveBeenCalled();
      expect(mockReleaseSignInCode).toHaveBeenCalledTimes(1);
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('rejects an existing iOS key before creating a new account', async () => {
      mockRequireAdmissionPayload.mockReturnValue({
        platform: 'ios',
        kind: 'assertion',
        challenge: 'challenge',
        payload: 'assertion',
        keyId: 'existing-key',
      });
      mockVerifyAdmissionAsync.mockResolvedValue({
        ok: true,
        platform: 'ios',
        keyId: 'existing-key',
        signCount: 1,
        existingKeyUserId: 'other-user',
      });
      mockCreateOrUpdateUser.mockImplementation(async (...args) =>
        (await args[7]?.())
          ? ({ success: true, user: fakeUser, isNew: true } as never)
          : ({ success: false, error: 'ADMISSION_REQUIRED' } as never)
      );

      const response = await POST(
        createRequest({
          provider: 'email',
          email: 'new@example.com',
          code: '123456',
          admission: { platform: 'ios' },
        })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
      expect(mockVerifyAdmissionAsync).toHaveBeenCalledTimes(1);
      expect(mockCommitSignInCode).not.toHaveBeenCalled();
      expect(mockReleaseSignInCode).toHaveBeenCalledTimes(1);
    });

    it.each([
      { provider: 'email' as const, email: 'new@example.com', code: '123456' },
      { provider: 'google' as const, idToken: 'google-id-token' },
    ])(
      'returns a retryable 500 when Android $provider admission verification is unavailable',
      async body => {
        mockRequireAdmissionPayload.mockReturnValue({
          platform: 'android',
          kind: 'assertion',
          challenge: 'challenge',
          payload: 'integrity-token',
        });
        mockVerifyNativeGoogleIdToken.mockResolvedValue({
          sub: 'google-sub',
          email: 'new@example.com',
        });
        mockVerifyAdmissionAsync.mockRejectedValue(new Error('provider unavailable'));

        const response = await POST(createRequest({ ...body, admission: { platform: 'android' } }));

        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: 'INTERNAL_ERROR' });
        expect(mockVerifyAdmissionAsync).toHaveBeenCalledTimes(1);
        expect(mockGenerateApiToken).not.toHaveBeenCalled();
        expect(mockCommitSignInCode).not.toHaveBeenCalled();
        expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
        if (body.provider === 'email') {
          expect(mockReserveSignInCode).toHaveBeenCalledTimes(1);
          expect(mockReleaseSignInCode).toHaveBeenCalledTimes(1);
          expect(mockVerifyNativeGoogleIdToken).not.toHaveBeenCalled();
        } else {
          expect(mockVerifyNativeGoogleIdToken).toHaveBeenCalledTimes(1);
          expect(mockReserveSignInCode).not.toHaveBeenCalled();
        }
      }
    );

    describe('Android identity ordering', () => {
      const androidAdmission = {
        platform: 'android',
        kind: 'assertion',
        challenge: 'challenge',
        payload: 'integrity-token',
      } as const;

      beforeEach(() => {
        mockRequireAdmissionPayload.mockReturnValue(androidAdmission);
      });

      it('rejects an invalid passkey ticket before verifying admission', async () => {
        mockReadSignInTicketWithUserAndSsoAuthority.mockResolvedValue(null);

        const response = await POST(
          createRequest({
            provider: 'passkey',
            ticket: 'ticket-1',
            admission: { platform: 'android' },
          })
        );

        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: 'INVALID_TICKET' });
        expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
        expect(mockConsumeSignInTicket).not.toHaveBeenCalled();
      });

      it.each([
        ['invalid', 401, 'INVALID_CODE'],
        ['too_many_attempts', 429, 'TOO_MANY_ATTEMPTS'],
        ['in_progress', 425, 'CODE_IN_PROGRESS'],
      ] as const)(
        'rejects %s email codes before verifying admission',
        async (reserveResult, status, error) => {
          mockReserveSignInCode.mockResolvedValue(reserveResult);

          const response = await POST(
            createRequest({
              provider: 'email',
              email: 'new@example.com',
              code: '123456',
              admission: { platform: 'android' },
            })
          );

          expect(response.status).toBe(status);
          expect(await response.json()).toEqual({ error });
          expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
          expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
        }
      );

      it('rejects an invalid Apple ID token before verifying admission', async () => {
        mockVerifyNativeAppleIdToken.mockRejectedValue(new NativeIdTokenError('bad token'));

        const response = await POST(
          createRequest({
            provider: 'apple',
            idToken: 'bad-token',
            admission: { platform: 'android' },
          })
        );

        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: 'INVALID_TOKEN' });
        expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
        expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
      });

      it('rejects an invalid Google ID token before verifying admission', async () => {
        mockVerifyNativeGoogleIdToken.mockRejectedValue(new NativeIdTokenError('bad token'));

        const response = await POST(
          createRequest({
            provider: 'google',
            idToken: 'bad-token',
            admission: { platform: 'android' },
          })
        );

        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: 'INVALID_TOKEN' });
        expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
        expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
      });

      it('rejects an invalid Google serverAuthCode before verifying admission', async () => {
        mockExchangeNativeGoogleAuthCode.mockRejectedValue(new NativeIdTokenError('bad code'));

        const response = await POST(
          createRequest({
            provider: 'google',
            serverAuthCode: 'bad-code',
            googleClientId: 'web-client-id',
            admission: { platform: 'android' },
          })
        );

        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: 'INVALID_TOKEN' });
        expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
        expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
      });

      it('rejects a blocked passkey account before verifying admission', async () => {
        mockReadSignInTicketWithUserAndSsoAuthority.mockResolvedValue({
          ticket: liveSignInTicket(),
          user: { ...fakeUser, blocked_reason: 'banned' },
          ssoAuthority: undefined,
        });

        const response = await POST(
          createRequest({
            provider: 'passkey',
            ticket: 'ticket-1',
            admission: { platform: 'android' },
          })
        );

        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'BLOCKED' });
        expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
        expect(mockConsumeSignInTicket).not.toHaveBeenCalled();
      });

      it('rejects an ineligible passkey account before verifying admission', async () => {
        mockCheckDomainSignInEligibility.mockResolvedValue({
          ok: false,
          status: 403,
          errorCode: 'SSO_ERROR',
          ssoOrganizationId: 'org-1',
        });

        const response = await POST(
          createRequest({
            provider: 'passkey',
            ticket: 'ticket-1',
            admission: { platform: 'android' },
          })
        );

        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({
          error: 'SSO_ERROR',
          ssoOrganizationId: 'org-1',
        });
        expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
        expect(mockConsumeSignInTicket).not.toHaveBeenCalled();
      });

      it('rejects a rate-limited passkey account before verifying admission', async () => {
        mockIsNativeTokenUserRateLimited.mockResolvedValue('limited');

        const response = await POST(
          createRequest({
            provider: 'passkey',
            ticket: 'ticket-1',
            admission: { platform: 'android' },
          })
        );

        expect(response.status).toBe(429);
        expect(await response.json()).toEqual({ error: 'RATE_LIMITED' });
        expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
        expect(mockConsumeSignInTicket).not.toHaveBeenCalled();
      });

      it('keeps an Android passkey ticket unconsumed when admission refuses', async () => {
        mockVerifyAdmissionAsync.mockResolvedValue({
          ok: false,
          errorCode: 'ADMISSION_REQUIRED',
          detail: {
            reason: 'integrity_device_not_recognized',
            source: 'play_integrity',
            proofPlatform: 'android',
            proofKind: 'assertion',
          },
        });

        const response = await POST(
          createRequest({
            provider: 'passkey',
            ticket: 'ticket-1',
            admission: { platform: 'android' },
          })
        );

        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
        expect(
          mockReadSignInTicketWithUserAndSsoAuthority.mock.invocationCallOrder[0]
        ).toBeLessThan(mockVerifyAdmissionAsync.mock.invocationCallOrder[0]);
        expect(mockConsumeSignInTicket).not.toHaveBeenCalled();
        expect(mockCreateDeviceSession).not.toHaveBeenCalled();
      });

      it('releases an Android email reservation when admission refuses', async () => {
        mockReserveSignInCode.mockResolvedValue('ok');
        mockVerifyAdmissionAsync.mockResolvedValue({
          ok: false,
          errorCode: 'ADMISSION_REQUIRED',
          detail: {
            reason: 'integrity_device_not_recognized',
            source: 'play_integrity',
            proofPlatform: 'android',
            proofKind: 'assertion',
          },
        });

        const response = await POST(
          createRequest({
            provider: 'email',
            email: 'new@example.com',
            code: '123456',
            admission: { platform: 'android' },
          })
        );

        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
        expect(mockCommitSignInCode).not.toHaveBeenCalled();
        expect(mockReleaseSignInCode).toHaveBeenCalledTimes(1);
        expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
      });

      it('rejects a rate-limited existing email account before verifying admission and releases the reservation', async () => {
        mockFindUserBySignInCodeEmail.mockResolvedValue(fakeUser);
        mockIsNativeTokenUserRateLimited.mockResolvedValue('limited');

        const response = await POST(
          createRequest({
            provider: 'email',
            email: fakeUser.google_user_email,
            code: '123456',
            admission: { platform: 'android' },
          })
        );

        expect(response.status).toBe(429);
        expect(await response.json()).toEqual({ error: 'RATE_LIMITED' });
        expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
        expect(mockReleaseSignInCode).toHaveBeenCalledTimes(1);
        expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
      });

      it('rejects a blocked existing email account before verifying admission and releases the reservation', async () => {
        mockFindUserBySignInCodeEmail.mockResolvedValue({
          ...fakeUser,
          blocked_reason: 'banned',
        });

        const response = await POST(
          createRequest({
            provider: 'email',
            email: fakeUser.google_user_email,
            code: '123456',
            admission: { platform: 'android' },
          })
        );

        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'BLOCKED' });
        expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
        expect(mockIsNativeTokenUserRateLimited).not.toHaveBeenCalled();
        expect(mockReleaseSignInCode).toHaveBeenCalledTimes(1);
        expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
      });

      it('checks an existing Android email account rate limit only once', async () => {
        mockFindUserBySignInCodeEmail.mockResolvedValue(fakeUser);
        mockVerifyAdmissionAsync.mockResolvedValue({ ok: true, platform: 'android' });
        mockCreateOrUpdateUser.mockResolvedValue({
          success: true,
          user: fakeUser,
          isNew: false,
        } as never);

        const response = await POST(
          createRequest({
            provider: 'email',
            email: fakeUser.google_user_email,
            code: '123456',
            admission: { platform: 'android' },
          })
        );

        expect(response.status).toBe(200);
        expect(mockIsNativeTokenUserRateLimited).toHaveBeenCalledTimes(1);
        expect(mockIsNativeTokenUserRateLimited).toHaveBeenCalledWith(
          expect.any(Object),
          fakeUser.id
        );
        expect(mockVerifyAdmissionAsync).toHaveBeenCalledTimes(1);
      });

      it('rejects a blocked auto-link account before verifying admission', async () => {
        mockVerifyNativeAppleIdToken.mockResolvedValue({
          sub: `apple-sub-${crypto.randomUUID()}`,
          email: `existing-${crypto.randomUUID()}@example.com`,
        });
        mockFindUserByEmail.mockResolvedValue({
          ...fakeUser,
          blocked_reason: 'banned',
        });

        const response = await POST(
          createRequest({
            provider: 'apple',
            idToken: 'apple-id-token',
            admission: { platform: 'android' },
          })
        );

        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'BLOCKED' });
        expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
        expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
      });

      it('checks an auto-link account rate limit only once across admission and settlement', async () => {
        mockVerifyNativeAppleIdToken.mockResolvedValue({
          sub: `apple-sub-${crypto.randomUUID()}`,
          email: `existing-${crypto.randomUUID()}@example.com`,
        });
        mockFindUserByEmail.mockResolvedValue(fakeUser);
        mockVerifyAdmissionAsync.mockResolvedValue({ ok: true, platform: 'android' });
        mockCreateOrUpdateUser.mockResolvedValue({
          success: true,
          user: fakeUser,
          isNew: false,
        } as never);

        const response = await POST(
          createRequest({
            provider: 'apple',
            idToken: 'apple-id-token',
            admission: { platform: 'android' },
          })
        );

        expect(response.status).toBe(200);
        expect(mockIsNativeTokenUserRateLimited).toHaveBeenCalledTimes(1);
        expect(mockIsNativeTokenUserRateLimited).toHaveBeenCalledWith(
          expect.any(Object),
          fakeUser.id
        );
        expect(mockVerifyAdmissionAsync).toHaveBeenCalledTimes(1);
      });
    });

    it('names the unknown-key recovery on the refusal and nothing else', async () => {
      mockVerifyAdmissionAsync.mockResolvedValue({
        ok: false,
        errorCode: 'ADMISSION_REQUIRED',
        recovery: 'IOS_ASSERTION_UNKNOWN_KEY',
        detail: {
          reason: 'assertion_key_unknown',
          source: 'apple',
          proofPlatform: 'ios',
          proofKind: 'assertion',
        },
      });

      const response = await POST(
        createRequest({
          provider: 'apple',
          idToken: 'apple-id-token',
          admission: { platform: 'ios' },
        })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: 'ADMISSION_REQUIRED',
        recovery: 'IOS_ASSERTION_UNKNOWN_KEY',
      });
      // Answered before any side effect: the retry the hint invites can neither
      // spend a provider call, an OTP reservation, nor settle an account.
      expect(mockVerifyNativeAppleIdToken).not.toHaveBeenCalled();
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
      expect(mockReserveSignInCode).not.toHaveBeenCalled();
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
    });

    it('adds no recovery field when the proof is missing', async () => {
      mockRequireAdmissionPayload.mockReturnValue(undefined);

      const response = await POST(
        createRequest({
          provider: 'email',
          email: 'new@example.com',
          code: '123456',
          admission: { platform: 'android' },
        })
      );

      expect(response.status).toBe(403);
      const body: unknown = await response.json();
      // The old body, byte for byte: no extra key on any other refusal.
      expect(body).toEqual({ error: 'ADMISSION_REQUIRED' });
      expect(Object.keys(body as Record<string, unknown>)).toEqual(['error']);
    });

    it.each(['ADMISSION_REQUIRED', 'INVALID_CODE'])(
      'adds no recovery field for a %s refusal that names none',
      async errorCode => {
        mockVerifyAdmissionAsync.mockResolvedValue({
          ok: false,
          errorCode,
          detail: {
            reason: 'assertion_invalid',
            source: 'apple',
            proofPlatform: 'ios',
            proofKind: 'assertion',
          },
        });

        const response = await POST(
          createRequest({
            provider: 'email',
            email: 'new@example.com',
            code: '123456',
            admission: { platform: 'android' },
          })
        );

        expect(response.status).toBe(403);
        const body: unknown = await response.json();
        expect(body).toEqual({ error: errorCode });
        expect(Object.keys(body as Record<string, unknown>)).toEqual(['error']);
      }
    );

    it('runs admission verification before provider verification', async () => {
      mockVerifyNativeGoogleIdToken.mockResolvedValue({
        sub: 'google-sub-1',
        email: 'googleuser@example.com',
      });

      const response = await POST(
        createRequest({ provider: 'google', idToken: 'google-id-token' })
      );
      expect(response.status).toBe(200);
      expect(mockVerifyAdmissionAsync.mock.invocationCallOrder[0]).toBeLessThan(
        mockVerifyNativeGoogleIdToken.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER
      );
    });

    // ── Fix 3: ownership check before code commit (email path) ─────────

    it('refuses ownership mismatch WITHOUT consuming the sign-in code (email path)', async () => {
      mockRequireAdmissionPayload.mockReturnValue({
        platform: 'ios',
        kind: 'assertion',
        challenge: 'ch123',
        payload: 'data',
        keyId: 'key1',
      });
      mockVerifyAdmissionAsync.mockResolvedValue({
        ok: true,
        platform: 'ios',
        keyId: 'key1',
        signCount: 11,
        existingKeyUserId: 'other-user',
      });

      const response = await POST(
        createRequest({
          provider: 'email',
          email: 'emailuser@example.com',
          code: '123456',
          admission: {},
        })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
      // Code must NOT be committed — ownership check happens before commit.
      expect(mockCommitSignInCode).not.toHaveBeenCalled();
      expect(mockReleaseSignInCode).toHaveBeenCalled();
      // The ownership mismatch is an expected refusal: counted beside the
      // per-event report, like the collision refusals.
      now.mockReturnValue(6_181_000);
      countAdmissionCondition('native_admission_missing');
      expect(
        aggregateLines().filter(line => line.metric === 'native_admission_refused')
      ).toHaveLength(1);
    });

    // ── Fix 1: KeyCollisionError is not swallowed ─────────────────────

    it('refuses attestation key collision before code commit (email path)', async () => {
      mockRequireAdmissionPayload.mockReturnValue({
        platform: 'ios',
        kind: 'attestation',
        challenge: 'ch123',
        payload: 'data',
        keyId: 'key1',
      });
      mockVerifyAdmissionAsync.mockResolvedValue({
        ok: true,
        platform: 'ios',
        keyId: 'key1',
        publicKey: 'base64pubkey',
        existingKeyUserId: 'other-user',
      });

      const response = await POST(
        createRequest({
          provider: 'email',
          email: 'emailuser@example.com',
          code: '123456',
          admission: {},
        })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
      // Code must NOT be committed — attestation ownership is checked pre-commit.
      expect(mockCommitSignInCode).not.toHaveBeenCalled();
      expect(mockReleaseSignInCode).toHaveBeenCalled();
      // The ownership mismatch is an expected refusal: counted beside the
      // per-event report, like the collision refusals.
      now.mockReturnValue(6_241_000);
      countAdmissionCondition('native_admission_missing');
      expect(
        aggregateLines().filter(line => line.metric === 'native_admission_refused')
      ).toHaveLength(1);
    });

    // ── Fix 3: KeyCollisionError during persistence does not burn the code ─

    it('refuses key collision during persistence without burning the sign-in code (email, supportsRefresh)', async () => {
      mockRequireAdmissionPayload.mockReturnValue({
        platform: 'ios',
        kind: 'attestation',
        challenge: 'ch123',
        payload: 'data',
        keyId: 'key1',
      });
      // Verification succeeds with no prior owner — passes preflight ownership check.
      mockVerifyAdmissionAsync.mockResolvedValue({
        ok: true,
        platform: 'ios',
        keyId: 'key1',
        publicKey: 'base64pubkey',
        // No existingKeyUserId — preflight check passes.
      });
      // But the transactional persistence throws KeyCollisionError (concurrent insert).
      mockCreateDeviceSessionWithAttestedKey.mockRejectedValue(new KeyCollisionError());

      const response = await POST(
        createRequest({
          provider: 'email',
          email: 'emailuser@example.com',
          code: '123456',
          supportsRefresh: true,
          admission: {},
        })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
      // Code must NOT be committed — persistence failed BEFORE commit.
      expect(mockCommitSignInCode).not.toHaveBeenCalled();
      // Code must be released so it remains usable.
      expect(mockReleaseSignInCode).toHaveBeenCalled();
      // The collision is counted and reported once per interval, so the
      // per-event report survives a window this instance never closes.
      expect(mockCaptureMessage).toHaveBeenCalledWith('native_attested_key_cross_user_collision');
      expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
      now.mockReturnValue(6_061_000);
      countAdmissionCondition('native_admission_missing');
      expect(
        aggregateLines().filter(line => line.metric === 'native_attested_key_cross_user_collision')
      ).toHaveLength(1);
      // The collision is also a refusal: both routes count the same pair.
      expect(
        aggregateLines().filter(line => line.metric === 'native_admission_refused')
      ).toHaveLength(1);
    });

    it('refuses key collision during persistence without burning the sign-in code (email, no supportsRefresh)', async () => {
      mockRequireAdmissionPayload.mockReturnValue({
        platform: 'ios',
        kind: 'attestation',
        challenge: 'ch123',
        payload: 'data',
        keyId: 'key1',
      });
      mockVerifyAdmissionAsync.mockResolvedValue({
        ok: true,
        platform: 'ios',
        keyId: 'key1',
        publicKey: 'base64pubkey',
      });
      mockPersistAttestedKey.mockRejectedValue(new KeyCollisionError());

      const response = await POST(
        createRequest({
          provider: 'email',
          email: 'emailuser@example.com',
          code: '123456',
          supportsRefresh: false,
          admission: {},
        })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
      expect(mockCommitSignInCode).not.toHaveBeenCalled();
      expect(mockReleaseSignInCode).toHaveBeenCalled();
      // The collision is counted and reported once per interval, so the
      // per-event report survives a window this instance never closes.
      expect(mockCaptureMessage).toHaveBeenCalledWith('native_attested_key_cross_user_collision');
      expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
      // The refusal lands in the pinned window; the next counted condition
      // closes it with this refusal as one count on the metric's line.
      now.mockReturnValue(6_121_000);
      countAdmissionCondition('native_admission_missing');
      const collisionLine = aggregateLines().find(
        line => line.metric === 'native_attested_key_cross_user_collision'
      );
      expect(collisionLine).toMatchObject({ count: 1 });
      // The collision is also a refusal: both routes count the same pair.
      const refusedLine = aggregateLines().find(line => line.metric === 'native_admission_refused');
      expect(refusedLine).toMatchObject({ count: 1 });
    });

    // ── Fix 1: KeyCollisionError is not swallowed ─────────────────────

    it('returns 403 ADMISSION_REQUIRED when persistAttestedKey throws KeyCollisionError (apple/google, no supportsRefresh)', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });
      mockRequireAdmissionPayload.mockReturnValue({
        platform: 'ios',
        kind: 'attestation',
        challenge: 'ch123',
        payload: 'data',
        keyId: 'key1',
      });
      mockVerifyAdmissionAsync.mockResolvedValue({
        ok: true,
        platform: 'ios',
        keyId: 'key1',
        publicKey: 'base64pubkey',
      });
      mockPersistAttestedKey.mockRejectedValue(new KeyCollisionError());

      const response = await POST(
        createRequest({
          provider: 'apple',
          idToken: 'apple-id-token',
          nonce: 'test-nonce',
          admission: {},
        })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
      // Must not issue credentials after collision.
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
    });

    it('returns 403 ADMISSION_REQUIRED when createDeviceSessionWithAttestedKey throws KeyCollisionError (apple/google, supportsRefresh)', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });
      mockRequireAdmissionPayload.mockReturnValue({
        platform: 'ios',
        kind: 'attestation',
        challenge: 'ch123',
        payload: 'data',
        keyId: 'key1',
      });
      mockVerifyAdmissionAsync.mockResolvedValue({
        ok: true,
        platform: 'ios',
        keyId: 'key1',
        publicKey: 'base64pubkey',
      });
      mockCreateDeviceSessionWithAttestedKey.mockRejectedValue(new KeyCollisionError());

      const response = await POST(
        createRequest({
          provider: 'apple',
          idToken: 'apple-id-token',
          nonce: 'test-nonce',
          supportsRefresh: true,
          admission: {},
        })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
    });

    it('counts the apple-path ownership mismatch without touching persistence', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });
      mockRequireAdmissionPayload.mockReturnValue({
        platform: 'ios',
        kind: 'attestation',
        challenge: 'ch123',
        payload: 'data',
        keyId: 'key1',
      });
      // The key is bound to another account, so the post-settlement ownership
      // check refuses this sign-in before any credential is persisted.
      mockVerifyAdmissionAsync.mockResolvedValue({
        ok: true,
        platform: 'ios',
        keyId: 'key1',
        publicKey: 'base64pubkey',
        existingKeyUserId: 'other-user',
      });

      const response = await POST(
        createRequest({
          provider: 'apple',
          idToken: 'apple-id-token',
          nonce: 'test-nonce',
          admission: {},
        })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
      // Refused before any credential persistence runs.
      expect(mockCreateDeviceSessionWithAttestedKey).not.toHaveBeenCalled();
      expect(mockPersistAttestedKey).not.toHaveBeenCalled();
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
      // The ownership mismatch keeps its per-event report and is counted.
      expect(mockCaptureMessage).toHaveBeenCalledWith('native_attested_key_ownership_mismatch');
      // The refusal lands in the pinned window; the next counted condition
      // closes it with this refusal as one count on the metric's line.
      now.mockReturnValue(6_121_000);
      countAdmissionCondition('native_admission_missing');
      expect(
        aggregateLines().filter(line => line.metric === 'native_admission_refused')
      ).toHaveLength(1);
    });

    // ── Fix 6: attestation key + session in one transaction ────────────

    it('uses createDeviceSessionWithAttestedKey when attestation and supportsRefresh', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });
      mockRequireAdmissionPayload.mockReturnValue({
        platform: 'ios',
        kind: 'attestation',
        challenge: 'ch123',
        payload: 'data',
        keyId: 'key1',
      });
      mockVerifyAdmissionAsync.mockResolvedValue({
        ok: true,
        platform: 'ios',
        keyId: 'key1',
        publicKey: 'base64pubkey',
      });
      mockCreateDeviceSessionWithAttestedKey.mockResolvedValue({
        token: 'short-jwt',
        refreshToken: 'refresh-abc',
        expiresIn: 3600,
        sessionId: 'session-1',
      });

      const response = await POST(
        createRequest({
          provider: 'apple',
          idToken: 'apple-id-token',
          nonce: 'test-nonce',
          supportsRefresh: true,
          admission: {},
        })
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        token: 'short-jwt',
        refreshToken: 'refresh-abc',
        expiresIn: 3600,
        created: false,
      });
      // Must use the transactional combined function, not separate calls.
      expect(mockCreateDeviceSessionWithAttestedKey).toHaveBeenCalledWith({
        userAgent: undefined,
        user: fakeUser,
        verification: expect.objectContaining({
          platform: 'ios',
          keyId: 'key1',
          publicKey: 'base64pubkey',
        }),
        signingSecret: expect.any(Promise),
      });
      expect(mockCreateDeviceSession).not.toHaveBeenCalled();
      expect(mockPersistAttestedKey).not.toHaveBeenCalled();
    });
  });

  describe('unexpected attested-key persistence failures', () => {
    const tokenFixture = [
      Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url'),
      Buffer.from(JSON.stringify({ sub: 'user-1' })).toString('base64url'),
      Buffer.from('fixture-signature-value').toString('base64url'),
    ].join('.');
    const publicKey = 'public-key-material-fixture';
    const accountEmail = 'appleuser@example.com';

    function persistenceFailure() {
      const rootCause = Object.assign(
        new Error(
          `duplicate key value violates unique constraint "native_attested_keys_pkey"; ` +
            `invalid input syntax: "quoted-input-fixture"\n` +
            `Key (public_key, email)=(${publicKey}, ${accountEmail}) already exists.\n` +
            `token=${tokenFixture}`
        ),
        { code: '23505' }
      );
      return new Error(
        `Failed query: insert into "native_attested_keys" values ($1, $2)\n` +
          `params: ${accountEmail}, ${publicKey}`,
        { cause: rootCause }
      );
    }

    function persistenceFailureLog() {
      return mockWarnExceptInTest.mock.calls
        .map(([message]: unknown[]) => {
          try {
            return JSON.parse(String(message)) as Record<string, unknown>;
          } catch {
            return undefined;
          }
        })
        .find(line => line?.event === 'native_attested_key_persist_failed_after_settlement');
    }

    function expectSanitizedTelemetry(supportsRefresh: boolean) {
      const captured = mockCaptureException.mock.calls[0]?.[0];
      const options = mockCaptureException.mock.calls[0]?.[1];
      expect(captured).toBeInstanceOf(Error);
      const error = captured as Error;
      const audio = JSON.stringify({ message: error.message, stack: error.stack, options });
      for (const leaked of [
        tokenFixture,
        publicKey,
        accountEmail,
        'quoted-input-fixture',
        'Key (public_key',
        'params:',
      ]) {
        expect(audio).not.toContain(leaked);
      }
      expect(error.message).toContain('duplicate key value violates unique constraint');
      expect(options).toEqual({
        tags: {
          operation: 'native_attested_key_persist',
          platform: 'ios',
          supportsRefresh: supportsRefresh ? 'true' : 'false',
          errorCode: '23505',
        },
      });

      const log = persistenceFailureLog();
      expect(log).toMatchObject({
        event: 'native_attested_key_persist_failed_after_settlement',
        platform: 'ios',
        supportsRefresh,
        errorName: 'Error',
        errorCode: '23505',
      });
      expect(log?.errorMessage).toContain('duplicate key value violates unique constraint');
      const logText = JSON.stringify(log);
      for (const leaked of [
        tokenFixture,
        publicKey,
        accountEmail,
        'quoted-input-fixture',
        'Key (public_key',
        'params:',
      ]) {
        expect(logText).not.toContain(leaked);
      }
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        'native_attested_key_persist_failed_after_settlement'
      );
    }

    it('falls back to an unbound refresh session and captures sanitized exception details', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: accountEmail,
      });
      mockRequireAdmissionPayload.mockReturnValue({
        platform: 'ios',
        kind: 'attestation',
        challenge: 'ch123',
        payload: 'data',
        keyId: 'key1',
      });
      mockVerifyAdmissionAsync.mockResolvedValue({
        ok: true,
        platform: 'ios',
        keyId: 'key1',
        publicKey,
      });
      mockCreateDeviceSessionWithAttestedKey.mockRejectedValue(persistenceFailure());

      const response = await POST(
        createRequest({
          provider: 'apple',
          idToken: 'apple-id-token',
          nonce: 'test-nonce',
          supportsRefresh: true,
          admission: {},
        })
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        token: 'session-jwt',
        refreshToken: 'session-refresh',
        expiresIn: 3600,
        created: false,
      });
      expect(mockCreateDeviceSessionWithCredentials).toHaveBeenCalled();
      expectSanitizedTelemetry(true);
    });

    it('falls back to an unbound bare session and captures sanitized exception details', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: accountEmail,
      });
      mockRequireAdmissionPayload.mockReturnValue({
        platform: 'ios',
        kind: 'attestation',
        challenge: 'ch123',
        payload: 'data',
        keyId: 'key1',
      });
      mockVerifyAdmissionAsync.mockResolvedValue({
        ok: true,
        platform: 'ios',
        keyId: 'key1',
        publicKey,
      });
      mockPersistAttestedKey.mockRejectedValue(persistenceFailure());

      const response = await POST(
        createRequest({
          provider: 'apple',
          idToken: 'apple-id-token',
          nonce: 'test-nonce',
          supportsRefresh: false,
          admission: {},
        })
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ token: 'minted-jwt', created: false });
      expect(mockCreateDeviceSession).toHaveBeenCalled();
      expectSanitizedTelemetry(false);
    });

    it('normalizes malformed thrown values without aborting the fallback', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: accountEmail,
      });
      mockRequireAdmissionPayload.mockReturnValue({
        platform: 'ios',
        kind: 'attestation',
        challenge: 'ch123',
        payload: 'data',
        keyId: 'key1',
      });
      mockVerifyAdmissionAsync.mockResolvedValue({
        ok: true,
        platform: 'ios',
        keyId: 'key1',
        publicKey,
      });
      const malformed: Record<string, unknown> = {};
      Object.defineProperty(malformed, 'message', {
        get() {
          throw new Error('throwing message getter');
        },
      });
      Object.defineProperty(malformed, 'code', {
        get() {
          throw new Error('throwing code getter');
        },
      });
      mockPersistAttestedKey.mockRejectedValue(malformed);

      const response = await POST(
        createRequest({
          provider: 'apple',
          idToken: 'apple-id-token',
          nonce: 'test-nonce',
          supportsRefresh: false,
          admission: {},
        })
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ token: 'minted-jwt', created: false });
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      const capturedMalformed = mockCaptureException.mock.calls[0]?.[0] as Error;
      expect(capturedMalformed.name).toBe('Error');
      expect(capturedMalformed.message).toBe('Unknown error');
      expect(mockCaptureException.mock.calls[0]?.[1]).toEqual({
        tags: {
          operation: 'native_attested_key_persist',
          platform: 'ios',
          supportsRefresh: 'false',
        },
      });
      expect(persistenceFailureLog()).toMatchObject({
        event: 'native_attested_key_persist_failed_after_settlement',
        platform: 'ios',
        supportsRefresh: false,
        errorName: 'Error',
        errorMessage: 'Unknown error',
      });
      expect(persistenceFailureLog()).not.toHaveProperty('errorCode');
    });
  });

  describe('supportsRefresh', () => {
    it('returns short-lived pair when supportsRefresh is true', async () => {
      mockVerifyNativeGoogleIdToken.mockResolvedValue({
        sub: 'google-sub-1',
        email: 'googleuser@example.com',
      });
      mockCreateDeviceSessionWithAttestedKey.mockResolvedValue({
        token: 'short-jwt',
        refreshToken: 'refresh-abc',
        expiresIn: 3600,
        sessionId: 'session-1',
      });

      const response = await POST(
        createRequest({
          provider: 'google',
          idToken: 'google-id-token',
          supportsRefresh: true,
        })
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        token: 'short-jwt',
        refreshToken: 'refresh-abc',
        expiresIn: 3600,
        created: false,
      });
      expect(mockCreateDeviceSessionWithAttestedKey).toHaveBeenCalledWith(
        expect.objectContaining({
          user: fakeUser,
          userAgent: undefined, // NextRequest has no user-agent header by default
        })
      );
      expect(mockCreateDeviceSession).not.toHaveBeenCalled();
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
      // idToken path records legacy use even with supportsRefresh.
      expect(mockCaptureMessage).toHaveBeenCalledWith('native_google_idtoken_legacy_count: 1');
    });

    it('returns a 30-day token when supportsRefresh is absent', async () => {
      mockVerifyNativeGoogleIdToken.mockResolvedValue({
        sub: 'google-sub-1',
        email: 'googleuser@example.com',
      });

      const response = await POST(
        createRequest({ provider: 'google', idToken: 'google-id-token' })
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ token: 'minted-jwt', created: false });
      expect(mockCreateDeviceSession).toHaveBeenCalledWith({
        userId: fakeUser.id,
        userAgent: undefined,
        expectedPeppers: {
          webSessionPepper: fakeUser.web_session_pepper,
          apiTokenPepper: fakeUser.api_token_pepper,
        },
      });
      expect(mockGenerateApiToken).toHaveBeenCalledWith(
        fakeUser,
        {
          deviceSessionId: 'session-1',
        },
        { expiresIn: 30 * 24 * 60 * 60, secret: SIGNING_SECRET }
      );
      expect(mockCaptureMessage).toHaveBeenCalledWith('native_token_legacy_long_lived_count: 1');
    });

    it('returns a 30-day token when supportsRefresh is false', async () => {
      mockVerifyNativeGoogleIdToken.mockResolvedValue({
        sub: 'google-sub-1',
        email: 'googleuser@example.com',
      });

      const response = await POST(
        createRequest({
          provider: 'google',
          idToken: 'google-id-token',
          supportsRefresh: false,
        })
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ token: 'minted-jwt', created: false });
      expect(mockCreateDeviceSession).toHaveBeenCalledWith({
        userId: fakeUser.id,
        userAgent: undefined,
        expectedPeppers: {
          webSessionPepper: fakeUser.web_session_pepper,
          apiTokenPepper: fakeUser.api_token_pepper,
        },
      });
      expect(mockGenerateApiToken).toHaveBeenCalledWith(
        fakeUser,
        {
          deviceSessionId: 'session-1',
        },
        { expiresIn: 30 * 24 * 60 * 60, secret: SIGNING_SECRET }
      );
      expect(mockCaptureMessage).toHaveBeenCalledWith('native_token_legacy_long_lived_count: 1');
    });
  });

  describe('deferred sign-in analytics', () => {
    const deferredEvent = {
      distinctId: 'googleuser@example.com',
      event: 'user_signed_in',
      properties: { name: 'Google User', id: 'user-1' },
    };

    beforeEach(() => {
      mockPosthogCapture.mockClear();
    });

    it('does not emit deferred sign-in event when user is blocked at post-settlement gate', async () => {
      mockVerifyNativeGoogleIdToken.mockResolvedValue({
        sub: 'google-sub-1',
        email: 'googleuser@example.com',
      });
      mockCreateOrUpdateUser.mockResolvedValue({
        success: true,
        user: { ...fakeUser, blocked_reason: 'manual block' },
        isNew: false,
        deferredSignInEvent: deferredEvent,
      } as never);

      const response = await POST(
        createRequest({ provider: 'google', idToken: 'google-id-token' })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'BLOCKED' });
      expect(mockPosthogCapture).not.toHaveBeenCalled();
    });

    it('refuses a settled user with a block timestamp before emitting analytics', async () => {
      mockVerifyNativeGoogleIdToken.mockResolvedValue({
        sub: 'google-sub-1',
        email: 'googleuser@example.com',
      });
      mockCreateOrUpdateUser.mockResolvedValue({
        success: true,
        user: { ...fakeUser, blocked_reason: null, blocked_at: '2026-01-15T12:00:00.000Z' },
        isNew: false,
        deferredSignInEvent: deferredEvent,
      } as never);

      const response = await POST(
        createRequest({ provider: 'google', idToken: 'google-id-token' })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'BLOCKED' });
      expect(mockPosthogCapture).not.toHaveBeenCalled();
    });

    it('does not emit deferred sign-in event when SSO is required', async () => {
      mockVerifyNativeGoogleIdToken.mockResolvedValue({
        sub: 'google-sub-1',
        email: 'googleuser@example.com',
      });
      mockCreateOrUpdateUser.mockResolvedValue({
        success: true,
        user: { ...fakeUser, google_user_email: 'user@sso-required.com' },
        isNew: false,
        deferredSignInEvent: deferredEvent,
      } as never);
      mockCheckDomainSignInEligibility
        .mockResolvedValueOnce({ ok: true, existingUser: false })
        .mockResolvedValueOnce({
          ok: false,
          status: 403,
          errorCode: 'SSO_ERROR',
          ssoOrganizationId: 'workos-organization-id',
        });

      const response = await POST(
        createRequest({ provider: 'google', idToken: 'google-id-token' })
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: 'SSO_ERROR',
        ssoOrganizationId: 'workos-organization-id',
      });
      expect(mockPosthogCapture).not.toHaveBeenCalled();
    });

    it('emits deferred sign-in event after all gates pass for successful native sign-in', async () => {
      mockVerifyNativeGoogleIdToken.mockResolvedValue({
        sub: 'google-sub-1',
        email: 'googleuser@example.com',
      });
      mockCreateOrUpdateUser.mockResolvedValue({
        success: true,
        user: fakeUser,
        isNew: false,
        deferredSignInEvent: deferredEvent,
      } as never);

      const response = await POST(
        createRequest({ provider: 'google', idToken: 'google-id-token' })
      );

      expect(response.status).toBe(200);
      expect(mockPosthogCapture).toHaveBeenCalledWith(deferredEvent);
      expect(mockPosthogCapture).toHaveBeenCalledTimes(1);
    });

    it('does not emit when createOrUpdateUser returns success without deferred event (new user sign-up)', async () => {
      mockVerifyNativeGoogleIdToken.mockResolvedValue({
        sub: 'google-sub-1',
        email: 'googleuser@example.com',
      });
      mockCreateOrUpdateUser.mockResolvedValue({
        success: true,
        user: fakeUser,
        isNew: true,
        // no deferredSignInEvent — new user sign-up, not a sign-in
      } as never);

      const response = await POST(
        createRequest({ provider: 'google', idToken: 'google-id-token' })
      );

      expect(response.status).toBe(200);
      expect(mockPosthogCapture).not.toHaveBeenCalled();
    });
  });

  describe('created field', () => {
    it('returns created: true for a new account on the email path', async () => {
      mockCreateOrUpdateUser.mockResolvedValue({
        success: true,
        user: fakeUser,
        isNew: true,
      } as never);

      const response = await POST(
        createRequest({ provider: 'email', email: 'new@example.com', code: '123456' })
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ token: 'minted-jwt', created: true });
    });

    it('returns created: true for a new account on the apple path', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });
      mockCreateOrUpdateUser.mockResolvedValue({
        success: true,
        user: fakeUser,
        isNew: true,
      } as never);

      const response = await POST(
        createRequest({ provider: 'apple', idToken: 'apple-id-token', nonce: 'test-nonce' })
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ token: 'minted-jwt', created: true });
    });

    it('returns created: true for a new account on the google path', async () => {
      mockVerifyNativeGoogleIdToken.mockResolvedValue({
        sub: 'google-sub-1',
        email: 'googleuser@example.com',
      });
      mockCreateOrUpdateUser.mockResolvedValue({
        success: true,
        user: fakeUser,
        isNew: true,
      } as never);

      const response = await POST(
        createRequest({ provider: 'google', idToken: 'google-id-token' })
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ token: 'minted-jwt', created: true });
    });

    it('returns created: false for an existing account on the email path', async () => {
      const response = await POST(
        createRequest({ provider: 'email', email: 'existing@example.com', code: '123456' })
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ token: 'minted-jwt', created: false });
    });
  });

  describe('passkey', () => {
    const ticketBody = { provider: 'passkey', ticket: 'ticket-1' } as const;

    // The tx stub is opaque: the route only forwards it to the claim, and the
    // real helper owns its construction.
    const stubTx = {} as never;

    beforeEach(() => {
      // The mocked factories honor the real helpers' contract: the claim runs
      // after the (mocked) insert, and a falsy claim result resolves null.
      mockCreateDeviceSession.mockImplementation(async params =>
        params.claim && !(await params.claim(stubTx)) ? null : 'legacy-session-1'
      );
      mockCreateDeviceSessionWithCredentials.mockImplementation(async params =>
        params.claim && !(await params.claim(stubTx))
          ? null
          : {
              token: 'session-jwt',
              refreshToken: 'session-refresh',
              expiresIn: 3600,
              sessionId: 'refresh-session-1',
            }
      );
    });

    it('exchanges a valid ticket for a device session without touching settlement or the OTP path', async () => {
      const response = await POST(createRequest({ ...ticketBody, supportsRefresh: true }));

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        token: 'session-jwt',
        refreshToken: 'session-refresh',
        expiresIn: 3600,
        created: false,
      });
      expect(mockReadSignInTicketWithUserAndSsoAuthority).toHaveBeenCalledWith('ticket-1');
      // The redemption is the claim the mock runs inside the session
      // transaction; the route itself never spends the ticket post-insert.
      expect(mockCreateDeviceSessionWithCredentials).toHaveBeenCalledWith({
        userId: fakeUser.id,
        userAgent: undefined,
        user: fakeUser,
        claim: expect.any(Function),
        signingSecret: expect.any(Promise),
      });
      expect(mockConsumeSignInTicket).toHaveBeenCalledTimes(1);
      expect(mockConsumeSignInTicket).toHaveBeenCalledWith('ticket-1', expect.anything());
      expect(mockCreateDeviceSession).not.toHaveBeenCalled();
      // The ticket is the identity proof: no account settlement.
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
      expect(mockPersistAttestedKey).not.toHaveBeenCalled();
      expect(mockCreateDeviceSessionWithAttestedKey).not.toHaveBeenCalled();
      // The email OTP reservation path stays untouched for a passkey.
      expect(mockReserveSignInCode).not.toHaveBeenCalled();
      expect(mockCommitSignInCode).not.toHaveBeenCalled();
      expect(mockReleaseSignInCode).not.toHaveBeenCalled();
      expect(mockConsumeSignInCode).not.toHaveBeenCalled();
      expect(mockRevokeDeviceSession).not.toHaveBeenCalled();
    });

    it('mints a legacy 30-day token when the client does not support refresh', async () => {
      const response = await POST(createRequest(ticketBody));

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ token: 'minted-jwt', created: false });
      expect(mockCreateDeviceSession).toHaveBeenCalledWith({
        userId: fakeUser.id,
        userAgent: undefined,
        claim: expect.any(Function),
      });
      expect(mockConsumeSignInTicket).toHaveBeenCalledTimes(1);
      expect(mockConsumeSignInTicket).toHaveBeenCalledWith('ticket-1', expect.anything());
      expect(mockGenerateApiToken).toHaveBeenCalledWith(
        fakeUser,
        {
          deviceSessionId: 'legacy-session-1',
        },
        { expiresIn: 30 * 24 * 60 * 60, secret: SIGNING_SECRET }
      );
    });

    it('signs in with a passkey but does not complete a pending link', async () => {
      const response = await POST(
        createRequest({ ...ticketBody, pendingLinkToken: 'pending-secret', supportsRefresh: true })
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        token: 'session-jwt',
        refreshToken: 'session-refresh',
        expiresIn: 3600,
        created: false,
      });
      expect(mockConsumeSignInTicket).toHaveBeenCalledTimes(1);
      expect(mockResolvePendingLink).not.toHaveBeenCalled();
    });

    it('does not deliver credentials when the redemption loses the race', async () => {
      mockCreateDeviceSessionWithCredentials.mockResolvedValueOnce(null);

      const response = await POST(
        createRequest({ ...ticketBody, pendingLinkToken: 'pending-secret', supportsRefresh: true })
      );

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'INVALID_TICKET' });
      expect(mockResolvePendingLink).not.toHaveBeenCalled();
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
      // The insert rolled back, so there is no session row left to compensate.
      expect(mockRevokeDeviceSession).not.toHaveBeenCalled();
      expect(mockCaptureMessage).not.toHaveBeenCalledWith('native_token_session_cleanup_failed');
    });

    it('refuses a replayed ticket with 401 INVALID_TICKET and leaves nothing to revoke', async () => {
      const first = await POST(createRequest({ ...ticketBody, supportsRefresh: true }));
      expect(first.status).toBe(200);
      // The claim ran once for the delivered session (the contract stub runs
      // it). The replay loses the redemption: with the ticket spent its claim
      // returns null, and the helper rolls the session back instead of
      // delivering credentials.
      mockConsumeSignInTicket.mockResolvedValueOnce(null);
      const replayed = await POST(createRequest({ ...ticketBody, supportsRefresh: true }));

      expect(replayed.status).toBe(401);
      expect(await replayed.json()).toEqual({ error: 'INVALID_TICKET' });
      expect(mockRevokeDeviceSession).not.toHaveBeenCalled();
      expect(mockConsumeSignInCode).not.toHaveBeenCalled();
    });

    it('refuses an expired ticket with 401 INVALID_TICKET and redeems nothing', async () => {
      mockReadSignInTicketWithUserAndSsoAuthority.mockResolvedValue(null);

      const response = await POST(
        createRequest({ provider: 'passkey', ticket: 'expired', supportsRefresh: true })
      );

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'INVALID_TICKET' });
      expect(mockConsumeSignInTicket).not.toHaveBeenCalled();
      expect(mockCreateDeviceSession).not.toHaveBeenCalled();
    });

    it('keeps the ticket usable when the domain check refuses', async () => {
      mockCheckDomainSignInEligibility.mockResolvedValue({
        ok: false,
        status: 503,
        errorCode: 'SSO_ERROR',
      });

      const refused = await POST(createRequest({ ...ticketBody, supportsRefresh: true }));

      expect(refused.status).toBe(503);
      expect(await refused.json()).toEqual({ error: 'SSO_ERROR' });
      expect(mockConsumeSignInTicket).not.toHaveBeenCalled();
      expect(mockCreateDeviceSessionWithCredentials).not.toHaveBeenCalled();

      // The same ticket still signs in once the domain check recovers.
      mockCheckDomainSignInEligibility.mockResolvedValue({ ok: true, existingUser: true });
      const retried = await POST(createRequest({ ...ticketBody, supportsRefresh: true }));

      expect(retried.status).toBe(200);
      expect(await retried.json()).toEqual({
        token: 'session-jwt',
        refreshToken: 'session-refresh',
        expiresIn: 3600,
        created: false,
      });
      expect(mockConsumeSignInTicket).toHaveBeenCalledTimes(1);
    });

    it('keeps the ticket usable when the domain check throws', async () => {
      mockCheckDomainSignInEligibility.mockRejectedValueOnce(new Error('policy db down'));

      await expect(POST(createRequest({ ...ticketBody, supportsRefresh: true }))).rejects.toThrow(
        'policy db down'
      );
      expect(mockConsumeSignInTicket).not.toHaveBeenCalled();

      mockCheckDomainSignInEligibility.mockResolvedValue({ ok: true, existingUser: true });
      const retried = await POST(createRequest({ ...ticketBody, supportsRefresh: true }));

      expect(retried.status).toBe(200);
      expect(mockConsumeSignInTicket).toHaveBeenCalledTimes(1);
    });

    it('keeps the ticket usable when the account is refused by the rate limit', async () => {
      mockIsNativeTokenUserRateLimited.mockResolvedValue('limited');

      const refused = await POST(createRequest({ ...ticketBody, supportsRefresh: true }));

      expect(refused.status).toBe(429);
      expect(await refused.json()).toEqual({ error: 'RATE_LIMITED' });
      expect(mockConsumeSignInTicket).not.toHaveBeenCalled();

      mockIsNativeTokenUserRateLimited.mockResolvedValue('allowed');
      const retried = await POST(createRequest({ ...ticketBody, supportsRefresh: true }));

      expect(retried.status).toBe(200);
      expect(mockConsumeSignInTicket).toHaveBeenCalledTimes(1);
    });

    it('refuses a loser of the ticket race on both paths and leaves nothing to revoke', async () => {
      // The read finds the row, so this request reaches session creation; the
      // redemption is what a concurrent request already won, and the helper
      // reports it by resolving null with nothing committed.
      mockCreateDeviceSessionWithCredentials.mockResolvedValueOnce(null);

      const refreshed = await POST(createRequest({ ...ticketBody, supportsRefresh: true }));

      expect(refreshed.status).toBe(401);
      expect(await refreshed.json()).toEqual({ error: 'INVALID_TICKET' });
      expect(mockRevokeDeviceSession).not.toHaveBeenCalled();
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
      expect(mockCaptureMessage).not.toHaveBeenCalledWith('native_token_session_cleanup_failed');

      mockCreateDeviceSession.mockResolvedValueOnce(null);
      const legacy = await POST(createRequest(ticketBody));

      expect(legacy.status).toBe(401);
      expect(await legacy.json()).toEqual({ error: 'INVALID_TICKET' });
      expect(mockRevokeDeviceSession).not.toHaveBeenCalled();
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
      expect(mockCaptureMessage).not.toHaveBeenCalledWith('native_token_session_cleanup_failed');
    });

    it('keeps the route catch harmless when the claim itself throws', async () => {
      // The helper's contract stub runs the claim after its insert; a claim
      // that THROWS (a real error, not a lost claim) propagates out of the
      // helper while no session id was assigned, and the route's catch must
      // not mask the error with a revoke of nothing.
      mockConsumeSignInTicket.mockRejectedValueOnce(new Error('claim db down'));

      await expect(POST(createRequest({ ...ticketBody, supportsRefresh: true }))).rejects.toThrow(
        'claim db down'
      );

      // The stub never returned credentials, so the route never assigned a
      // session id; there is nothing for the catch to revoke, and the thrown
      // error propagates unchanged.
      expect(mockRevokeDeviceSession).not.toHaveBeenCalled();
    });

    it('refuses an attested key owned by another user before spending the ticket', async () => {
      mockVerifyAdmissionAsync.mockResolvedValueOnce({
        ok: true,
        platform: 'ios',
        keyId: 'key1',
        existingKeyUserId: 'another-user',
      });

      const response = await POST(createRequest({ ...ticketBody, supportsRefresh: true }));

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({ error: 'ADMISSION_REQUIRED' });
      expect(mockConsumeSignInTicket).not.toHaveBeenCalled();
      expect(mockCreateDeviceSessionWithCredentials).not.toHaveBeenCalled();
    });

    it('revokes the session when a later throw arrives after the session was assigned', async () => {
      jest.mocked(scheduleNewSignInCheck).mockRejectedValueOnce(new Error('sign-in check failed'));

      await expect(POST(createRequest({ ...ticketBody, supportsRefresh: true }))).rejects.toThrow(
        'sign-in check failed'
      );

      expect(mockRevokeDeviceSession).toHaveBeenCalledWith(
        'refresh-session-1',
        'sign_in_not_completed'
      );
    });

    it('does not spend the ticket when the session cannot be created', async () => {
      mockCreateDeviceSessionWithCredentials.mockRejectedValueOnce(new Error('db down'));

      await expect(POST(createRequest({ ...ticketBody, supportsRefresh: true }))).rejects.toThrow(
        'db down'
      );

      // The helper throws before its transaction can run the claim.
      expect(mockConsumeSignInTicket).not.toHaveBeenCalled();
    });

    it('rejects a blocked user without minting a session', async () => {
      mockReadSignInTicketWithUserAndSsoAuthority.mockResolvedValueOnce({
        ticket: liveSignInTicket(),
        user: { ...fakeUser, blocked_reason: 'banned' },
        ssoAuthority: undefined,
      });

      const response = await POST(createRequest({ ...ticketBody, supportsRefresh: true }));

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'BLOCKED' });
      expect(mockCreateDeviceSession).not.toHaveBeenCalled();
    });

    it('rejects a user with a block timestamp without minting a session', async () => {
      mockReadSignInTicketWithUserAndSsoAuthority.mockResolvedValueOnce({
        ticket: liveSignInTicket(),
        user: {
          ...fakeUser,
          blocked_reason: null,
          blocked_at: '2026-01-15T12:00:00.000Z',
        },
        ssoAuthority: undefined,
      });

      const response = await POST(createRequest({ ...ticketBody, supportsRefresh: true }));

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'BLOCKED' });
      expect(mockCreateDeviceSession).not.toHaveBeenCalled();
    });

    it('refuses an SSO-required domain instead of bypassing it', async () => {
      mockCheckDomainSignInEligibility.mockResolvedValue({
        ok: false,
        status: 403,
        errorCode: 'SSO_ERROR',
        ssoOrganizationId: 'workos-organization-id',
      });

      const response = await POST(createRequest({ ...ticketBody, supportsRefresh: true }));

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: 'SSO_ERROR',
        ssoOrganizationId: 'workos-organization-id',
      });
      expect(mockCheckDomainSignInEligibility).toHaveBeenCalledWith(fakeUser.google_user_email, {
        knownExistingUser: { google_user_email: fakeUser.google_user_email },
      });
      const lastOptions = mockCheckDomainSignInEligibility.mock.calls.at(-1)?.[1];
      expect(lastOptions).not.toHaveProperty('preloadedSsoAuthority');
      expect(mockCreateDeviceSession).not.toHaveBeenCalled();
    });

    it('forwards the joined SSO authority to the domain check', async () => {
      const ssoAuthority = { status: 'not_required' as const, domain: 'example.com' };
      mockReadSignInTicketWithUserAndSsoAuthority.mockResolvedValueOnce({
        ticket: liveSignInTicket(),
        user: fakeUser,
        ssoAuthority,
      });

      const response = await POST(createRequest({ ...ticketBody, supportsRefresh: true }));

      expect(response.status).toBe(200);
      expect(mockCheckDomainSignInEligibility).toHaveBeenCalledWith(fakeUser.google_user_email, {
        knownExistingUser: { google_user_email: fakeUser.google_user_email },
        preloadedSsoAuthority: ssoAuthority,
      });
    });

    it('refuses a ticket whose user row is gone while keeping its account attribution', async () => {
      const ticketUserId = `native-${crypto.randomUUID()}`;
      mockReadSignInTicketWithUserAndSsoAuthority.mockResolvedValueOnce({
        ticket: { ...liveSignInTicket(), kilo_user_id: ticketUserId },
        user: null,
        ssoAuthority: undefined,
      });

      const response = await POST(createRequest({ ...ticketBody, supportsRefresh: true }));

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'INVALID_TICKET' });
      expect(mockConsumeSignInTicket).not.toHaveBeenCalled();
      expect(mockCreateDeviceSessionWithCredentials).not.toHaveBeenCalled();
      expect(mockCreateDeviceSession).not.toHaveBeenCalled();
      expect(
        await db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, ticketUserId))
      ).toEqual([
        expect.objectContaining({
          user_id: ticketUserId,
          outcome: 'failure',
          failure_reason: 'invalid_ticket',
        }),
      ]);
    });

    it('propagates a failed credential transaction with no session left to revoke', async () => {
      mockCreateDeviceSessionWithCredentials.mockRejectedValueOnce(new Error('create failed'));

      await expect(POST(createRequest({ ...ticketBody, supportsRefresh: true }))).rejects.toThrow(
        'create failed'
      );

      // The session and its credentials commit together, so a create that fails
      // persisted nothing for the cleanup path to revoke.
      expect(mockCreateDeviceSession).not.toHaveBeenCalled();
      expect(mockRevokeDeviceSession).not.toHaveBeenCalled();
    });

    it('surfaces the credential transaction error even when a cleanup revoke would fail', async () => {
      mockCreateDeviceSessionWithCredentials.mockRejectedValueOnce(new Error('create failed'));
      mockRevokeDeviceSession.mockRejectedValueOnce(new Error('revoke failed'));

      await expect(POST(createRequest({ ...ticketBody, supportsRefresh: true }))).rejects.toThrow(
        'create failed'
      );

      expect(mockRevokeDeviceSession).not.toHaveBeenCalled();
      expect(mockCaptureMessage).not.toHaveBeenCalledWith('native_token_session_cleanup_failed');
    });

    it('requires a ticket', async () => {
      const response = await POST(createRequest({ provider: 'passkey' }));

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'INVALID_REQUEST' });
      expect(mockConsumeSignInTicket).not.toHaveBeenCalled();
    });
  });

  describe('rate limits', () => {
    it('refuses a rate-limited address before verifying admission or the provider', async () => {
      mockIsNativeTokenAddressRateLimited.mockResolvedValue(true);
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });

      const response = await POST(
        createRequest({ provider: 'apple', idToken: 'apple-id-token', nonce: 'test-nonce' })
      );

      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error: 'RATE_LIMITED' });
      expect(mockIsNativeTokenAddressRateLimited).toHaveBeenCalledWith(expect.any(Object));
      expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
      expect(mockVerifyNativeAppleIdToken).not.toHaveBeenCalled();
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('leaves the account rule unspent when the address is already rate limited', async () => {
      mockIsNativeTokenAddressRateLimited.mockResolvedValue(true);

      await POST(createRequest({ provider: 'apple', idToken: 'apple-id-token', nonce: 'nonce' }));

      expect(mockIsNativeTokenUserRateLimited).not.toHaveBeenCalled();
    });

    it('refuses a rate-limited account after settlement and writes no session', async () => {
      mockIsNativeTokenUserRateLimited.mockResolvedValue('limited');
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });

      const response = await POST(
        createRequest({
          provider: 'apple',
          idToken: 'apple-id-token',
          nonce: 'test-nonce',
          supportsRefresh: true,
        })
      );

      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error: 'RATE_LIMITED' });
      expect(mockIsNativeTokenUserRateLimited).toHaveBeenCalledWith(
        expect.any(Object),
        fakeUser.id
      );
      expect(mockCreateDeviceSessionWithAttestedKey).not.toHaveBeenCalled();
      expect(mockCreateDeviceSession).not.toHaveBeenCalled();
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
    });

    it('answers a retryable 503 and writes no session when the account limiter cannot answer', async () => {
      mockIsNativeTokenUserRateLimited.mockResolvedValue('unavailable');
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });

      const response = await POST(
        createRequest({
          provider: 'apple',
          idToken: 'apple-id-token',
          nonce: 'test-nonce',
          supportsRefresh: true,
        })
      );

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'RATE_LIMIT_UNAVAILABLE' });
      expect(mockCreateDeviceSessionWithAttestedKey).not.toHaveBeenCalled();
      expect(mockCreateDeviceSession).not.toHaveBeenCalled();
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
    });

    it('refuses an oversized body with 413 before admission or settlement', async () => {
      const response = await POST(
        createRequest({ provider: 'apple', idToken: 'x'.repeat(70 * 1024) })
      );

      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ error: 'PAYLOAD_TOO_LARGE' });
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('refuses a rate-limited account on the passkey path without minting a session', async () => {
      mockIsNativeTokenUserRateLimited.mockResolvedValue('limited');

      const response = await POST(
        createRequest({ provider: 'passkey', ticket: 'ticket-1', supportsRefresh: true })
      );

      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error: 'RATE_LIMITED' });
      expect(mockConsumeSignInTicket).not.toHaveBeenCalled();
      expect(mockCreateDeviceSession).not.toHaveBeenCalled();
    });

    it('releases the email code reservation when the account is rate limited', async () => {
      mockIsNativeTokenUserRateLimited.mockResolvedValue('limited');

      const response = await POST(
        createRequest({ provider: 'email', email: 'emailuser@example.com', code: '123456' })
      );

      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error: 'RATE_LIMITED' });
      expect(mockCommitSignInCode).not.toHaveBeenCalled();
      expect(mockReleaseSignInCode).toHaveBeenCalled();
      expect(mockGenerateApiToken).not.toHaveBeenCalled();
    });
  });

  describe('single-use provider assertions', () => {
    it('returns 503 NONCE_STORE_UNAVAILABLE when the Google record cannot be written', async () => {
      mockVerifyNativeGoogleIdToken.mockRejectedValue(
        new NonceStoreUnavailableError('Google token record unavailable')
      );

      const response = await POST(
        createRequest({ provider: 'google', idToken: 'google-id-token' })
      );

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'NONCE_STORE_UNAVAILABLE' });
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });

    it('returns 401 INVALID_TOKEN for a Google token that was already spent', async () => {
      mockVerifyNativeGoogleIdToken.mockRejectedValue(
        new NativeIdTokenError('Google ID token already used')
      );

      const response = await POST(
        createRequest({ provider: 'google', idToken: 'google-id-token' })
      );

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'INVALID_TOKEN' });
      expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    });
  });

  describe('mobile admission telemetry', () => {
    const mobileRequest = (body: unknown, version = '1.0.16') =>
      new NextRequest('http://localhost:3000/api/auth/native/token', {
        method: 'POST',
        body: JSON.stringify(body),
        headers: {
          'Content-Type': 'application/json',
          'x-kilo-client': 'mobile',
          'x-kilo-app-platform': 'android',
          'x-kilo-app-version': version,
        },
      });

    let logSpy: jest.SpiedFunction<typeof console.log>;

    beforeEach(() => {
      logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      logSpy.mockRestore();
    });

    /**
     * The records this route emitted for the cohort. The real REST timing
     * wrapper also logs here, so only the admission record is selected.
     */
    const admissionRecords = () =>
      logSpy.mock.calls
        .map(call => JSON.parse(String(call[0])) as Record<string, unknown>)
        .filter(line => line['type'] === 'native_admission');

    it('writes one record for an issued token', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });

      const response = await POST(mobileRequest({ provider: 'apple', idToken: 'apple-id-token' }));

      expect(response.status).toBe(200);
      expect(admissionRecords()).toEqual([
        {
          type: 'native_admission',
          route: '/api/auth/native/token',
          headerPlatform: 'android',
          headerVersion: '1.0.16',
          admission: 'passed',
          proofPlatform: 'ios',
          outcome: 'token_issued',
        },
      ]);
    });

    it('writes nothing for a non-mobile caller', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });

      const response = await POST(
        new NextRequest('http://localhost:3000/api/auth/native/token', {
          method: 'POST',
          body: JSON.stringify({ provider: 'apple', idToken: 'apple-id-token' }),
          headers: { 'Content-Type': 'application/json', 'x-kilo-client': 'web' },
        })
      );

      expect(response.status).toBe(200);
      expect(admissionRecords()).toEqual([]);
    });

    it('distinguishes an absent admission field from a supplied malformed one', async () => {
      mockRequireAdmissionPayload.mockImplementation(actualRequireAdmissionPayload);

      const absent = await POST(mobileRequest({ provider: 'apple', idToken: 'apple-id-token' }));
      expect(absent.status).toBe(403);

      const malformed = await POST(
        mobileRequest({
          provider: 'apple',
          idToken: 'apple-id-token',
          admission: { platform: 'ios' },
        })
      );
      expect(malformed.status).toBe(403);

      const records = admissionRecords();
      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({
        admission: 'missing',
        reason: 'absent',
        outcome: 'admission_refused',
      });
      expect(records[1]).toMatchObject({
        admission: 'malformed',
        reason: 'kind_invalid',
        outcome: 'admission_refused',
      });
    });

    it('classifies retired legacy issuance before admission', async () => {
      const env = jest.replaceProperty(process, 'env', {
        ...process.env,
        RETIRE_LEGACY_DEVICE_ISSUANCE: 'on',
      });
      try {
        const response = await POST(mobileRequest({ provider: 'apple', idToken: 'fixture' }));
        expect(response.status).toBe(410);
        expect(admissionRecords()).toEqual([
          {
            type: 'native_admission',
            route: '/api/auth/native/token',
            headerPlatform: 'android',
            headerVersion: '1.0.16',
            admission: 'not_attempted',
            reason: 'legacy_credential_issuance_retired',
            outcome: 'request_rejected',
          },
        ]);
        expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
      } finally {
        env.restore();
      }
    });

    it('separates a body the schema rejected from an admission stage', async () => {
      const response = await POST(mobileRequest({ provider: 'unknown-provider' }));

      expect(response.status).toBe(400);
      expect(admissionRecords()).toEqual([
        {
          type: 'native_admission',
          route: '/api/auth/native/token',
          headerPlatform: 'android',
          headerVersion: '1.0.16',
          admission: 'not_attempted',
          reason: 'invalid_request',
          outcome: 'request_rejected',
        },
      ]);
      expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
    });

    it('records a malformed JSON body as invalid_json', async () => {
      const response = await POST(
        new NextRequest('http://localhost:3000/api/auth/native/token', {
          method: 'POST',
          body: '{',
          headers: {
            'Content-Type': 'application/json',
            'x-kilo-client': 'mobile',
            'x-kilo-app-platform': 'android',
            'x-kilo-app-version': '1.0.16',
          },
        })
      );

      expect(response.status).toBe(400);
      expect(admissionRecords()[0]).toMatchObject({
        reason: 'invalid_json',
        outcome: 'request_rejected',
      });
    });

    it('records an Android identity rejection before admission as identity_rejected, not incomplete', async () => {
      mockRequireAdmissionPayload.mockReturnValue({
        platform: 'android',
        kind: 'assertion',
        challenge: 'challenge',
        payload: 'integrity-token',
      });
      mockReserveSignInCode.mockResolvedValue('invalid');

      const response = await POST(
        mobileRequest({
          provider: 'email',
          email: 'new@example.com',
          code: '123456',
          admission: { platform: 'android' },
        })
      );

      expect(response.status).toBe(401);
      expect(admissionRecords()[0]).toMatchObject({
        admission: 'not_attempted',
        reason: 'identity_rejected',
        outcome: 'request_rejected',
      });
      expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
    });

    it('records a verifier refusal with its fixed reason and diagnostics', async () => {
      mockVerifyAdmissionAsync.mockResolvedValue({
        ok: false,
        errorCode: 'ADMISSION_REQUIRED',
        detail: {
          reason: 'integrity_cert_digest_mismatch',
          source: 'play_integrity',
          proofPlatform: 'android',
          proofKind: 'assertion',
          android: {
            appRecognition: 'play_recognized',
            certificatePresent: false,
            deviceIntegrity: 'meets_device_integrity',
          },
        },
      });

      const response = await POST(
        mobileRequest({ provider: 'email', email: 'new@example.com', code: '123456' })
      );

      expect(response.status).toBe(403);
      expect(admissionRecords()[0]).toMatchObject({
        admission: 'refused',
        reason: 'integrity_cert_digest_mismatch',
        admissionSource: 'play_integrity',
        proofPlatform: 'android',
        proofKind: 'assertion',
        android: {
          appRecognition: 'play_recognized',
          certificatePresent: false,
          deviceIntegrity: 'meets_device_integrity',
        },
        outcome: 'admission_refused',
      });
    });

    it('records a provider fault as a fault, never as a refusal', async () => {
      mockVerifyAdmissionAsync.mockRejectedValue(new Error('provider unavailable'));

      const response = await POST(
        mobileRequest({ provider: 'email', email: 'new@example.com', code: '123456' })
      );

      expect(response.status).toBe(500);
      expect(admissionRecords()[0]).toMatchObject({
        admission: 'provider_fault',
        outcome: 'admission_provider_fault',
      });
    });

    it('classifies a pre-admission infrastructure fault as failed, not identity_rejected', async () => {
      mockRequireAdmissionPayload.mockReturnValue({
        platform: 'android',
        kind: 'assertion',
        challenge: 'challenge',
        payload: 'integrity-token',
      });
      mockVerifyNativeAppleIdToken.mockRejectedValue(
        new NonceStoreUnavailableError('Apple nonce store unavailable')
      );

      const response = await POST(mobileRequest({ provider: 'apple', idToken: 'apple-id-token' }));

      expect(response.status).toBe(503);
      expect(admissionRecords()[0]).toMatchObject({
        admission: 'not_attempted',
        outcome: 'failed',
      });
      expect(admissionRecords()[0]).not.toHaveProperty('reason');
      expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
    });

    it('does not count a 403 after accepted admission as an admission refusal', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });
      mockCheckDomainSignInEligibility.mockResolvedValue({
        ok: false,
        status: 403,
        errorCode: 'SSO_ERROR',
        ssoOrganizationId: 'org-1',
      });

      const response = await POST(mobileRequest({ provider: 'apple', idToken: 'apple-id-token' }));

      expect(response.status).toBe(403);
      expect(admissionRecords()[0]).toMatchObject({
        admission: 'passed',
        proofPlatform: 'ios',
        outcome: 'refused_after_admission',
      });
    });

    it('does not count a 429 after accepted admission as an admission refusal', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });
      mockIsNativeTokenUserRateLimited.mockResolvedValue('limited');

      const response = await POST(mobileRequest({ provider: 'apple', idToken: 'apple-id-token' }));

      expect(response.status).toBe(429);
      expect(admissionRecords()[0]).toMatchObject({
        admission: 'passed',
        outcome: 'refused_after_admission',
      });
    });

    it('records an address rate limit as pre-admission and touches no proof', async () => {
      mockIsNativeTokenAddressRateLimited.mockResolvedValue(true);

      const response = await POST(mobileRequest({ provider: 'apple', idToken: 'apple-id-token' }));

      expect(response.status).toBe(429);
      expect(admissionRecords()[0]).toMatchObject({
        admission: 'not_attempted',
        reason: 'address_rate_limited',
        outcome: 'rate_limited_before_admission',
      });
      expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
    });

    it('records a thrown request as a 500 failure', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });
      mockCreateOrUpdateUser.mockRejectedValue(new Error('database down'));

      await expect(
        POST(mobileRequest({ provider: 'apple', idToken: 'apple-id-token' }))
      ).rejects.toThrow('database down');

      expect(admissionRecords()[0]).toMatchObject({
        admission: 'passed',
        outcome: 'failed_after_admission',
      });
    });

    it('carries no client-supplied value into the record', async () => {
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });

      await POST(
        mobileRequest({
          provider: 'apple',
          idToken: 'sensitive-id-token',
          nonce: 'sensitive-nonce',
        })
      );

      const serialized = JSON.stringify(admissionRecords());
      for (const secret of ['sensitive-id-token', 'sensitive-nonce', 'appleuser']) {
        expect(serialized).not.toContain(secret);
      }
      // The marketing version identifies a cohort, not a build or install.
      expect(serialized).toContain('"headerVersion":"1.0.16"');
    });
  });

  describe('audit row email', () => {
    const rowsFor = (column: 'user_id' | 'subject_email_hash', value: string | null) => {
      if (value === null) throw new Error('the test environment has no email hash key');
      return db.select().from(auth_audit_logs).where(eq(auth_audit_logs[column], value));
    };
    const appleBody = { provider: 'apple', idToken: 'apple-id-token', nonce: 'test-nonce' };

    it("hashes the resolved account's email, not the ID token's", async () => {
      const account = {
        ...fakeUser,
        id: `native-${crypto.randomUUID()}`,
        google_user_email: `primary-${crypto.randomUUID()}@example.com`,
      } as User;
      const tokenEmail = `apple-relay-${crypto.randomUUID()}@example.com`;
      mockVerifyNativeAppleIdToken.mockResolvedValue({ sub: 'apple-sub-1', email: tokenEmail });
      mockCreateOrUpdateUser.mockResolvedValue({
        success: true,
        user: account,
        isNew: false,
      } as never);

      expect((await POST(createRequest(appleBody))).status).toBe(200);

      expect(await rowsFor('subject_email_hash', await authAuditEmailHash(tokenEmail))).toEqual([]);
      expect(await rowsFor('user_id', account.id)).toEqual([
        expect.objectContaining({
          outcome: 'success',
          subject_email_hash: await authAuditEmailHash(account.google_user_email),
        }),
      ]);
    });

    it('hashes the email of the blocked account a provider identity names', async () => {
      const account = {
        ...fakeUser,
        id: `native-${crypto.randomUUID()}`,
        google_user_email: `primary-${crypto.randomUUID()}@example.com`,
        blocked_reason: 'abuse',
      } as User;
      const tokenEmail = `apple-relay-${crypto.randomUUID()}@example.com`;
      const providerSub = `apple-sub-${crypto.randomUUID()}`;
      await db.insert(kilocode_users).values({
        id: account.id,
        google_user_email: account.google_user_email,
        google_user_name: 'Blocked User',
        google_user_image_url: '',
        stripe_customer_id: 'cus_test',
        blocked_reason: 'abuse',
      });
      await db.insert(user_auth_provider).values({
        kilo_user_id: account.id,
        provider: 'apple',
        provider_account_id: providerSub,
        email: tokenEmail,
        avatar_url: '',
      });

      try {
        mockVerifyNativeAppleIdToken.mockResolvedValue({ sub: providerSub, email: tokenEmail });

        expect((await POST(createRequest(appleBody))).status).toBe(403);

        expect(await rowsFor('user_id', account.id)).toEqual([
          expect.objectContaining({
            outcome: 'failure',
            failure_reason: 'blocked',
            subject_email_hash: await authAuditEmailHash(account.google_user_email),
          }),
        ]);
      } finally {
        await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, account.id));
        await db.delete(kilocode_users).where(eq(kilocode_users.id, account.id));
      }
    });

    it('hashes the presented address when a refusal resolved no account', async () => {
      const email = `unknown-${crypto.randomUUID()}@example.com`;
      mockReserveSignInCode.mockResolvedValue('invalid');

      const response = await POST(createRequest({ provider: 'email', email, code: '000000' }));

      expect(response.status).toBe(401);
      expect(await rowsFor('subject_email_hash', await authAuditEmailHash(email))).toEqual([
        expect.objectContaining({ user_id: null, failure_reason: 'invalid_code' }),
      ]);
    });
  });

  describe('new sign-in check', () => {
    const mockScheduleNewSignInCheck = jest.mocked(scheduleNewSignInCheck);

    beforeEach(() => {
      mockScheduleNewSignInCheck.mockResolvedValue(undefined);
      mockVerifyNativeAppleIdToken.mockResolvedValue({
        sub: 'apple-sub-1',
        email: 'appleuser@example.com',
      });
    });

    it('checks an iOS sign-in by its attested key', async () => {
      const response = await POST(
        createRequest({ provider: 'apple', idToken: 'apple-id-token', supportsRefresh: true })
      );

      expect(response.status).toBe(200);
      expect(mockScheduleNewSignInCheck).toHaveBeenCalledTimes(1);
      expect(mockScheduleNewSignInCheck).toHaveBeenCalledWith({
        user: fakeUser,
        method: 'apple',
        device: { kind: 'ios_attested_key', keyId: 'key1' },
        headers: expect.any(Headers),
      });
    });

    it('checks an Android sign-in without a device key', async () => {
      mockVerifyAdmissionAsync.mockResolvedValue({ ok: true, platform: 'android' });
      const request = new NextRequest('http://localhost:3000/api/auth/native/token', {
        method: 'POST',
        body: JSON.stringify({ provider: 'email', email: 'emailuser@example.com', code: '1' }),
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Kilo-Code/1.0.4 (android)' },
      });

      const response = await POST(request);

      expect(response.status).toBe(200);
      expect(mockScheduleNewSignInCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'email',
          device: { kind: 'no_install_key' },
        })
      );
    });

    it('checks a passkey sign-in once its ticket is redeemed', async () => {
      const response = await POST(createRequest({ provider: 'passkey', ticket: 'ticket-1' }));

      expect(response.status).toBe(200);
      expect(mockScheduleNewSignInCheck).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'passkey' })
      );
    });

    it('does not check a refused sign-in', async () => {
      mockVerifyNativeAppleIdToken.mockRejectedValue(new NativeIdTokenError('bad token'));

      const response = await POST(createRequest({ provider: 'apple', idToken: 'bad' }));

      expect(response.status).toBe(401);
      expect(mockScheduleNewSignInCheck).not.toHaveBeenCalled();
    });

    it('does not check a sign-in whose code was already spent', async () => {
      mockCommitSignInCode.mockResolvedValue(false);
      mockConsumeSignInCode.mockResolvedValue(false);

      const response = await POST(
        createRequest({ provider: 'email', email: 'emailuser@example.com', code: '1' })
      );

      expect(response.status).toBe(401);
      expect(mockScheduleNewSignInCheck).not.toHaveBeenCalled();
    });
  });
});
