import { NextRequest, NextResponse } from 'next/server';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import { APP_URL } from '@kilocode/web-shared/lib/constants';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromBearerForCredentialExchange: jest.fn(),
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));
jest.mock('@/lib/auth/device-sessions');
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: jest.fn(),
  warnExceptInTest: jest.fn(),
  errorExceptInTest: jest.fn(),
  sentryLogger: jest.fn(() => jest.fn()),
}));
jest.mock('@/lib/auth/native-admission', () => ({
  ...jest.requireActual('@/lib/auth/native-admission'),
  requireAdmissionPayload: jest.fn(),
  verifyAdmissionAsync: jest.fn(),
}));
jest.mock('@/lib/auth/native-token-rate-limit', () => ({
  isNativeTokenAddressRateLimited: jest.fn(),
  checkNativeTokenUserRateLimit: jest.fn(),
}));
jest.mock('@/lib/auth/email-signin-eligibility', () => ({
  checkDomainSignInEligibility: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({
  captureMessage: jest.fn(),
}));

/**
 * The admission aggregate flushes on wall-clock window boundaries, so refusal
 * tests pin the clock and force a flush at a later instant.
 */
const now = jest.spyOn(Date, 'now');

import { POST } from './route';
import {
  getUserFromBearerForCredentialExchange,
  getUserFromSessionForCredentialIssuance,
} from '@kilocode/web-shared/lib/user/server';
import {
  createDeviceSessionWithAttestedKey,
  createDeviceSessionWithCredentials,
} from '@/lib/auth/device-sessions';
import {
  KeyCollisionError,
  requireAdmissionPayload,
  verifyAdmissionAsync,
  countAdmissionCondition,
  resetAdmissionCountersForTests,
} from '@/lib/auth/native-admission';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  checkNativeTokenUserRateLimit,
  isNativeTokenAddressRateLimited,
} from '@/lib/auth/native-token-rate-limit';
import { checkDomainSignInEligibility } from '@/lib/auth/email-signin-eligibility';
import { captureMessage } from '@sentry/nextjs';
import { auth_audit_logs, type User } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { eq } from 'drizzle-orm';
import {
  authAuditEmailHash,
  setAuthActionSinkForTest,
  type AuthActionEvent,
} from '@/lib/auth/auth-audit';

const mockGetUserFromBearer = jest.mocked(getUserFromBearerForCredentialExchange);
const mockGetUserFromSession = jest.mocked(getUserFromSessionForCredentialIssuance);
const mockCreateDeviceSessionWithAttestedKey = jest.mocked(createDeviceSessionWithAttestedKey);
const mockCreateDeviceSessionWithCredentials = jest.mocked(createDeviceSessionWithCredentials);
const mockRequireAdmissionPayload = jest.mocked(requireAdmissionPayload);
const mockVerifyAdmissionAsync = jest.mocked(verifyAdmissionAsync);
const mockAddressRateLimited = jest.mocked(isNativeTokenAddressRateLimited);
const mockUserRateLimit = jest.mocked(checkNativeTokenUserRateLimit);
const mockEligibility = jest.mocked(checkDomainSignInEligibility);
const mockCaptureMessage = jest.mocked(captureMessage);

const fakeUser = {
  id: 'user-1',
  api_token_pepper: 'pepper',
  google_user_email: 'user@example.com',
} as User;

/** The aggregate telemetry line the counter writes once per closed window. */
type AggregateLine = {
  event: 'native_admission_aggregate';
  metric: string;
  count: number;
};

function aggregateLines(): AggregateLine[] {
  return jest.mocked(warnExceptInTest).mock.calls.flatMap(([message]: unknown[]) => {
    const parsed = JSON.parse(String(message)) as { event?: string };
    return parsed.event === 'native_admission_aggregate' ? [parsed as AggregateLine] : [];
  });
}

describe('POST /api/auth/native/exchange', () => {
  const createRequest = (headers: Record<string, string> = {}) =>
    new NextRequest('http://localhost:3000/api/auth/native/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ admission: { platform: 'android' } }),
    });

  const bearerHeaders = { Authorization: 'Bearer old-token' };
  const sessionHeaders = { Origin: new URL(APP_URL).origin };

  beforeEach(() => {
    jest.clearAllMocks();
    now.mockReturnValue(6_000_000);
    resetAdmissionCountersForTests();
    mockCreateDeviceSessionWithAttestedKey.mockReset();
    mockRequireAdmissionPayload.mockReturnValue({
      platform: 'android',
      kind: 'assertion',
      challenge: 'challenge',
      payload: 'integrity-token',
    });
    mockVerifyAdmissionAsync.mockResolvedValue({ ok: true, platform: 'android' });
    mockAddressRateLimited.mockResolvedValue(false);
    mockUserRateLimit.mockResolvedValue('allowed');
    mockEligibility.mockResolvedValue({ ok: true, existingUser: true });
  });

  it('answers 429 to a limited address before the admission gate and any credential read', async () => {
    mockAddressRateLimited.mockResolvedValue(true);
    const request = createRequest(bearerHeaders);

    const response = await POST(request);

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'RATE_LIMITED' });
    expect(mockAddressRateLimited).toHaveBeenCalledWith(request);
    expect(mockRequireAdmissionPayload).not.toHaveBeenCalled();
    expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
    expect(mockGetUserFromBearer).not.toHaveBeenCalled();
    expect(mockGetUserFromSession).not.toHaveBeenCalled();
    expect(mockCreateDeviceSessionWithCredentials).not.toHaveBeenCalled();
    expect(mockCreateDeviceSessionWithAttestedKey).not.toHaveBeenCalled();
  });

  it('lets a limiter failure surface instead of reading a credential', async () => {
    mockAddressRateLimited.mockRejectedValue(new Error('firewall transport failed'));

    await expect(POST(createRequest(bearerHeaders))).rejects.toThrow('firewall transport failed');

    expect(mockRequireAdmissionPayload).not.toHaveBeenCalled();
    expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
    expect(mockGetUserFromBearer).not.toHaveBeenCalled();
    expect(mockCreateDeviceSessionWithCredentials).not.toHaveBeenCalled();
  });

  it('refuses a request with no proof before reading any credential', async () => {
    mockRequireAdmissionPayload.mockReturnValue(undefined);

    const response = await POST(createRequest(bearerHeaders));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
    expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
    expect(mockGetUserFromBearer).not.toHaveBeenCalled();
    expect(mockGetUserFromSession).not.toHaveBeenCalled();
    expect(mockCreateDeviceSessionWithCredentials).not.toHaveBeenCalled();
  });

  it('refuses a device the verifier rejects', async () => {
    mockVerifyAdmissionAsync.mockResolvedValue({
      ok: false,
      errorCode: 'ADMISSION_REQUIRED',
      detail: {
        reason: 'challenge_unknown_or_expired',
        source: 'challenge',
        proofPlatform: 'android',
      },
    });

    const response = await POST(createRequest(bearerHeaders));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
    expect(mockGetUserFromBearer).not.toHaveBeenCalled();
  });

  it('reports a provider outage as a retryable 500', async () => {
    mockVerifyAdmissionAsync.mockRejectedValue(new Error('provider unavailable'));

    const response = await POST(createRequest(bearerHeaders));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'INTERNAL_ERROR' });
    expect(mockGetUserFromBearer).not.toHaveBeenCalled();
  });

  it('refuses an SSO-required domain account and writes no session', async () => {
    mockGetUserFromBearer.mockResolvedValue({ user: fakeUser, authFailedResponse: null });
    mockEligibility.mockResolvedValue({
      ok: false,
      status: 403,
      errorCode: 'SSO_ERROR',
      ssoOrganizationId: 'org-1',
    });

    const response = await POST(createRequest(bearerHeaders));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'SSO_ERROR', ssoOrganizationId: 'org-1' });
    expect(mockCreateDeviceSessionWithCredentials).not.toHaveBeenCalled();
    expect(mockCreateDeviceSessionWithAttestedKey).not.toHaveBeenCalled();
  });

  it('refuses a per-account limited exchange and writes no session', async () => {
    mockGetUserFromBearer.mockResolvedValue({ user: fakeUser, authFailedResponse: null });
    mockUserRateLimit.mockResolvedValue('limited');

    const response = await POST(createRequest(bearerHeaders));

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'RATE_LIMITED' });
    expect(mockCreateDeviceSessionWithCredentials).not.toHaveBeenCalled();
    expect(mockCreateDeviceSessionWithAttestedKey).not.toHaveBeenCalled();
  });

  it('returns 200 with short-lived pair when authenticated', async () => {
    mockGetUserFromBearer.mockResolvedValue({
      user: fakeUser,
      authFailedResponse: null,
    });
    mockCreateDeviceSessionWithCredentials.mockResolvedValue({
      token: 'short-jwt',
      refreshToken: 'refresh-abc',
      expiresIn: 3600,
      sessionId: 'session-1',
    });

    const response = await POST(createRequest(bearerHeaders));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      token: 'short-jwt',
      refreshToken: 'refresh-abc',
      expiresIn: 3600,
    });
    expect(mockAddressRateLimited).toHaveBeenCalledTimes(1);
    expect(mockCreateDeviceSessionWithCredentials).toHaveBeenCalledWith({
      userId: fakeUser.id,
      userAgent: undefined,
      user: fakeUser,
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockGetUserFromBearer).toHaveBeenCalledWith(expect.any(Headers), {
      legacy: 'five-year-api',
    });
    expect(mockGetUserFromSession).not.toHaveBeenCalled();
  });

  it('returns the bearer failure without falling back to a session', async () => {
    mockGetUserFromBearer.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(failureResult('Invalid token'), { status: 401 }),
    });

    const response = await POST(createRequest(bearerHeaders));
    expect(response.status).toBe(401);
    expect(mockGetUserFromSession).not.toHaveBeenCalled();
    expect(mockCreateDeviceSessionWithCredentials).not.toHaveBeenCalled();
  });

  it('does not issue credentials when the bearer user is blocked', async () => {
    mockGetUserFromBearer.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(failureResult('User blocked'), { status: 403 }),
    });

    const response = await POST(createRequest(bearerHeaders));
    expect(response.status).toBe(403);
    expect(mockCreateDeviceSessionWithCredentials).not.toHaveBeenCalled();
  });

  it('rejects a cookie request with no origin before authenticating', async () => {
    const response = await POST(createRequest());

    expect(response.status).toBe(403);
    expect(mockGetUserFromSession).not.toHaveBeenCalled();
    expect(mockCreateDeviceSessionWithCredentials).not.toHaveBeenCalled();
  });

  it('rejects a cookie request with a foreign origin before authenticating', async () => {
    const response = await POST(createRequest({ Origin: 'https://evil.example' }));

    expect(response.status).toBe(403);
    expect(mockGetUserFromSession).not.toHaveBeenCalled();
    expect(mockCreateDeviceSessionWithCredentials).not.toHaveBeenCalled();
  });

  it('binds a verified iOS key and creates the session in one call', async () => {
    mockRequireAdmissionPayload.mockReturnValue({
      platform: 'ios',
      kind: 'attestation',
      challenge: 'challenge',
      payload: 'attestation-object',
      keyId: 'ios-key',
    });
    mockVerifyAdmissionAsync.mockResolvedValue({
      ok: true,
      platform: 'ios',
      keyId: 'ios-key',
      publicKey: 'spki',
    });
    mockGetUserFromBearer.mockResolvedValue({ user: fakeUser, authFailedResponse: null });
    mockCreateDeviceSessionWithAttestedKey.mockResolvedValue({
      token: 'short-jwt',
      refreshToken: 'refresh-abc',
      expiresIn: 3600,
      sessionId: 'session-1',
    });

    const response = await POST(createRequest(bearerHeaders));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      token: 'short-jwt',
      refreshToken: 'refresh-abc',
      expiresIn: 3600,
    });
    expect(mockCreateDeviceSessionWithAttestedKey).toHaveBeenCalledWith({
      userAgent: undefined,
      user: fakeUser,
      verification: { ok: true, platform: 'ios', keyId: 'ios-key', publicKey: 'spki' },
    });
    expect(mockCreateDeviceSessionWithCredentials).not.toHaveBeenCalled();
  });

  it('refuses a key that belongs to another account', async () => {
    mockVerifyAdmissionAsync.mockResolvedValue({
      ok: true,
      platform: 'ios',
      keyId: 'ios-key',
      existingKeyUserId: 'user-2',
    });
    mockGetUserFromBearer.mockResolvedValue({ user: fakeUser, authFailedResponse: null });

    const response = await POST(createRequest(bearerHeaders));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
    expect(mockCreateDeviceSessionWithAttestedKey).not.toHaveBeenCalled();
    expect(mockCreateDeviceSessionWithCredentials).not.toHaveBeenCalled();
    expect(mockCaptureMessage).toHaveBeenCalledWith('native_attested_key_ownership_mismatch');
    // The ownership mismatch is an expected refusal: it is counted.
    // The refusal lands in the pinned window; the next counted condition
    // closes it with this refusal as one count on the metric's line.
    now.mockReturnValue(6_121_000);
    countAdmissionCondition('native_admission_missing');
    expect(
      aggregateLines().filter(line => line.metric === 'native_admission_refused')
    ).toHaveLength(1);
  });

  it('refuses when the key row collides with another account', async () => {
    mockVerifyAdmissionAsync.mockResolvedValue({ ok: true, platform: 'ios', keyId: 'ios-key' });
    mockGetUserFromBearer.mockResolvedValue({ user: fakeUser, authFailedResponse: null });
    mockCreateDeviceSessionWithAttestedKey.mockRejectedValue(new KeyCollisionError());

    const response = await POST(createRequest(bearerHeaders));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
    expect(mockCreateDeviceSessionWithCredentials).not.toHaveBeenCalled();
    // The collision is counted and reported once per interval, so the
    // per-event report survives a window this instance never closes.
    expect(mockCaptureMessage).toHaveBeenCalledWith('native_attested_key_cross_user_collision');
    // The refusal lands in the pinned window; the next counted condition
    // closes it with this refusal as one count on the metric's line.
    now.mockReturnValue(6_121_000);
    countAdmissionCondition('native_admission_missing');
    const collisionLine = aggregateLines().find(
      line => line.metric === 'native_attested_key_cross_user_collision'
    );
    expect(collisionLine).toMatchObject({ count: 1 });
    expect(
      aggregateLines().filter(line => line.metric === 'native_admission_refused')
    ).toHaveLength(1);
  });

  it('reports a key persistence failure instead of issuing an unbound credential', async () => {
    mockVerifyAdmissionAsync.mockResolvedValue({ ok: true, platform: 'ios', keyId: 'ios-key' });
    mockGetUserFromBearer.mockResolvedValue({ user: fakeUser, authFailedResponse: null });
    mockCreateDeviceSessionWithAttestedKey.mockRejectedValue(new Error('db unavailable'));

    const response = await POST(createRequest(bearerHeaders));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'INTERNAL_ERROR' });
    expect(mockCreateDeviceSessionWithCredentials).not.toHaveBeenCalled();
  });

  it('issues credentials for a same-origin authenticated browser session', async () => {
    mockGetUserFromSession.mockResolvedValue({ user: fakeUser, authFailedResponse: null });
    mockCreateDeviceSessionWithCredentials.mockResolvedValue({
      token: 'short-jwt',
      refreshToken: 'refresh-abc',
      expiresIn: 3600,
      sessionId: 'session-1',
    });

    const response = await POST(createRequest(sessionHeaders));

    expect(response.status).toBe(200);
    expect(mockGetUserFromSession).toHaveBeenCalledWith();
    expect(mockGetUserFromBearer).not.toHaveBeenCalled();
    expect(mockCreateDeviceSessionWithCredentials).toHaveBeenCalledWith({
      userId: fakeUser.id,
      userAgent: undefined,
      user: fakeUser,
    });
  });

  describe('audit', () => {
    let events: AuthActionEvent[];

    beforeEach(() => {
      events = [];
      setAuthActionSinkForTest(event => events.push(event));
    });

    afterEach(() => {
      setAuthActionSinkForTest(null);
    });

    it('records an exchange as a native sign-in of the bearer account, with its email hash', async () => {
      const email = `exchange-${crypto.randomUUID()}@example.com`;
      const user = {
        ...fakeUser,
        id: `exchange-${crypto.randomUUID()}`,
        google_user_email: email,
      } as User;
      mockGetUserFromBearer.mockResolvedValue({ user, authFailedResponse: null });
      mockCreateDeviceSessionWithCredentials.mockResolvedValue({
        token: 'short-jwt',
        refreshToken: 'refresh-abc',
        expiresIn: 3600,
        sessionId: 'session-1',
      });

      expect((await POST(createRequest(bearerHeaders))).status).toBe(200);

      const rows = await db
        .select()
        .from(auth_audit_logs)
        .where(eq(auth_audit_logs.user_id, user.id));
      expect(rows).toEqual([
        expect.objectContaining({
          action: 'auth.sign_in',
          outcome: 'success',
          method: 'human_bearer',
          metadata: { client: 'native', exchange: true },
          subject_email_hash: await authAuditEmailHash(email),
        }),
      ]);
      const recorded = JSON.stringify({ rows, events });
      expect(recorded).not.toContain('short-jwt');
      expect(recorded).not.toContain('refresh-abc');
      expect(recorded).not.toContain('old-token');
      expect(recorded).not.toContain(email);
    });

    it('stores a refusal of a known account and logs a rate-limited exchange only', async () => {
      const user = { ...fakeUser, id: `exchange-${crypto.randomUUID()}` } as User;
      mockVerifyAdmissionAsync.mockResolvedValue({
        ok: true,
        platform: 'ios',
        keyId: 'ios-key',
        existingKeyUserId: 'another-account',
      });
      mockGetUserFromBearer.mockResolvedValue({ user, authFailedResponse: null });

      expect((await POST(createRequest(bearerHeaders))).status).toBe(403);
      mockAddressRateLimited.mockResolvedValue(true);
      expect((await POST(createRequest(bearerHeaders))).status).toBe(429);

      expect(
        await db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, user.id))
      ).toEqual([
        expect.objectContaining({ outcome: 'failure', failure_reason: 'admission_required' }),
      ]);
      expect(events).toEqual([
        expect.objectContaining({ failureReason: 'admission_required', stored: true }),
        expect.objectContaining({ userId: null, failureReason: 'rate_limited', stored: false }),
      ]);
    });

    it.each([
      ['email_domain_blocked', 'Access denied (R0)'],
      ['account_blocked', 'Access denied (R1)'],
    ] as const)(
      'stores the refusal audit subject when %s refuses a known account before issuance',
      async (refusalReason, message) => {
        const email = `refused-${crypto.randomUUID()}@blocked.example`;
        const userId = `exchange-refused-${crypto.randomUUID()}`;
        mockGetUserFromBearer.mockResolvedValue({
          user: null,
          authFailedResponse: NextResponse.json(failureResult(message), { status: 403 }),
          authorizationRefused: true,
          refusalReason,
          refusedAccount: { id: userId, email },
        });

        expect((await POST(createRequest(bearerHeaders))).status).toBe(403);

        expect(
          await db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, userId))
        ).toEqual([
          expect.objectContaining({
            action: 'auth.sign_in',
            outcome: 'failure',
            method: 'human_bearer',
            failure_reason: refusalReason,
            user_id: userId,
            subject_email_hash: await authAuditEmailHash(email),
          }),
        ]);
        expect(events).toEqual([
          expect.objectContaining({
            userId,
            failureReason: refusalReason,
            stored: true,
            persisted: true,
          }),
        ]);
      }
    );

    it('stores the refusal audit subject when refusedAccount is returned without refusalReason', async () => {
      const email = `refused-noreason-${crypto.randomUUID()}@example.com`;
      const userId = `exchange-refused-noreason-${crypto.randomUUID()}`;
      mockGetUserFromBearer.mockResolvedValue({
        user: null,
        authFailedResponse: NextResponse.json(failureResult('Device session inactive'), {
          status: 401,
        }),
        refusedAccount: { id: userId, email },
      });

      expect((await POST(createRequest(bearerHeaders))).status).toBe(401);

      expect(
        await db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, userId))
      ).toEqual([
        expect.objectContaining({
          action: 'auth.sign_in',
          outcome: 'failure',
          method: 'human_bearer',
          user_id: userId,
          subject_email_hash: await authAuditEmailHash(email),
        }),
      ]);
      expect(events).toEqual([
        expect.objectContaining({
          userId,
          stored: true,
          persisted: true,
        }),
      ]);
    });
  });
});
