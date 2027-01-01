import {
  createSignInCode,
  deleteSignInCode,
} from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import { sendSignInCodeEmail } from '@kilocode/web-shared/lib/email';
import { captureException, captureMessage } from '@sentry/nextjs';
import {
  checkEmailSignInEligibility,
  isSendBudgetRefused,
} from '@/lib/auth/email-signin-eligibility';
import {
  countAdmissionCondition,
  KeyCollisionError,
  PlayIntegrityCallerRateLimitError,
  PlayIntegrityDecodeBudgetExhaustedError,
  reportAttestedKeyCollision,
  verifyAdmissionAsync,
} from '@/lib/auth/native-admission';
import { NextRequest } from 'next/server';

jest.mock('@kilocode/web-shared/lib/auth/magic-link-tokens');
jest.mock('@kilocode/web-shared/lib/email');
jest.mock('@/lib/auth/email-signin-eligibility');
jest.mock('@/lib/auth/native-admission', () => ({
  ...jest.requireActual('@/lib/auth/native-admission'),
  verifyAdmissionAsync: jest.fn(),
  countAdmissionCondition: jest.fn(),
  reportAttestedKeyCollision: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({
  captureMessage: jest.fn(),
  captureException: jest.fn(),
}));

import { POST } from './route';

const mockCreateSignInCode = jest.mocked(createSignInCode);
const mockDeleteSignInCode = jest.mocked(deleteSignInCode);
const mockSendSignInCodeEmail = jest.mocked(sendSignInCodeEmail);
const mockCheckEmailSignInEligibility = jest.mocked(checkEmailSignInEligibility);
const mockIsSendBudgetRefused = jest.mocked(isSendBudgetRefused);
const mockVerifyAdmissionAsync = jest.mocked(verifyAdmissionAsync);
const mockCountAdmissionCondition = jest.mocked(countAdmissionCondition);
const mockReportAttestedKeyCollision = jest.mocked(reportAttestedKeyCollision);
const mockCaptureMessage = jest.mocked(captureMessage);
const mockCaptureException = jest.mocked(captureException);

const VALID_KEY_ID = 'A'.repeat(43);

const VALID_ADMISSION = {
  platform: 'ios',
  kind: 'attestation',
  challenge: 'challenge-abc',
  payload: 'attestation-payload',
  keyId: VALID_KEY_ID,
} as const;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe('POST /api/auth/native/otp', () => {
  const createRequest = (body: unknown) =>
    new NextRequest('http://localhost:3000/api/auth/native/otp', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    });

  const createMalformedRequest = () =>
    new NextRequest('http://localhost:3000/api/auth/native/otp', {
      method: 'POST',
      body: '{',
      headers: { 'Content-Type': 'application/json' },
    });

  beforeEach(() => {
    jest.clearAllMocks();

    mockIsSendBudgetRefused.mockResolvedValue(false);
    mockCheckEmailSignInEligibility.mockResolvedValue({ ok: true });
    mockCreateSignInCode.mockResolvedValue({
      code: '123456',
      challengeId: 'c0000000-0000-0000-0000-000000000001',
    });
    mockSendSignInCodeEmail.mockResolvedValue({ sent: true });
    mockVerifyAdmissionAsync.mockResolvedValue({
      ok: true,
      platform: 'ios',
      keyId: VALID_KEY_ID,
    });
  });

  it('accepts a present, valid admission proof and sends the code by email', async () => {
    const response = await POST(
      createRequest({ email: 'user@example.com', admission: VALID_ADMISSION })
    );
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data).toEqual({
      success: true,
      challengeId: 'c0000000-0000-0000-0000-000000000001',
    });
    expect(mockVerifyAdmissionAsync).toHaveBeenCalledWith(
      {
        platform: 'ios',
        kind: 'attestation',
        challenge: 'challenge-abc',
        payload: 'attestation-payload',
        keyId: VALID_KEY_ID,
      },
      { callerAddress: 'unknown' }
    );
    expect(mockCountAdmissionCondition).not.toHaveBeenCalledWith('native_otp_without_admission');
    expect(mockCreateSignInCode).toHaveBeenCalledWith('user@example.com');
    expect(mockSendSignInCodeEmail).toHaveBeenCalledWith('user@example.com', '123456');
  });

  it('refuses a present, invalid admission proof before eligibility, code issuance, or mail', async () => {
    mockVerifyAdmissionAsync.mockResolvedValue({
      ok: false,
      errorCode: 'ADMISSION_REQUIRED',
      detail: {
        reason: 'challenge_unknown_or_expired',
        source: 'challenge',
        proofPlatform: 'ios',
      },
    });

    const response = await POST(
      createRequest({ email: 'user@example.com', admission: VALID_ADMISSION })
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'ADMISSION_REQUIRED',
    });
    expect(mockCountAdmissionCondition).toHaveBeenCalledWith('native_admission_refused');
    expect(mockCheckEmailSignInEligibility).not.toHaveBeenCalled();
    expect(mockCreateSignInCode).not.toHaveBeenCalled();
    expect(mockSendSignInCodeEmail).not.toHaveBeenCalled();
  });

  it('refuses a KeyCollisionError with 403 ADMISSION_REQUIRED, never a retryable 503', async () => {
    mockVerifyAdmissionAsync.mockRejectedValue(new KeyCollisionError());

    const response = await POST(
      createRequest({ email: 'user@example.com', admission: VALID_ADMISSION })
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'ADMISSION_REQUIRED',
    });
    expect(mockReportAttestedKeyCollision).toHaveBeenCalledTimes(1);
    expect(mockCheckEmailSignInEligibility).not.toHaveBeenCalled();
    expect(mockCreateSignInCode).not.toHaveBeenCalled();
    expect(mockSendSignInCodeEmail).not.toHaveBeenCalled();
  });

  it('returns 429 for a rate-limited request without calling the admission verifier', async () => {
    // The firewall budget is spent before any proof decode: a limited caller
    // must never burn Play Integrity / attestation quota, reach eligibility,
    // or trigger a code or mail.
    mockIsSendBudgetRefused.mockResolvedValue(true);

    const response = await POST(
      createRequest({ email: 'user@example.com', admission: VALID_ADMISSION })
    );

    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'SIGNUP-RATE-LIMITED',
    });
    expect(mockIsSendBudgetRefused).toHaveBeenCalledWith(
      'user@example.com',
      expect.any(NextRequest)
    );
    expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
    expect(mockCheckEmailSignInEligibility).not.toHaveBeenCalled();
    expect(mockCreateSignInCode).not.toHaveBeenCalled();
    expect(mockSendSignInCodeEmail).not.toHaveBeenCalled();
  });

  it('returns 403 for an invalid admission after an allowed budget, without a code or mail', async () => {
    mockIsSendBudgetRefused.mockResolvedValue(false);
    mockVerifyAdmissionAsync.mockResolvedValue({
      ok: false,
      errorCode: 'ADMISSION_REQUIRED',
      detail: {
        reason: 'challenge_unknown_or_expired',
        source: 'challenge',
        proofPlatform: 'ios',
      },
    });

    const response = await POST(
      createRequest({ email: 'user@example.com', admission: VALID_ADMISSION })
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'ADMISSION_REQUIRED',
    });
    // Budget first, admission second, and nothing downstream of admission ran.
    const budgetOrder = mockIsSendBudgetRefused.mock.invocationCallOrder[0];
    const verifyOrder = mockVerifyAdmissionAsync.mock.invocationCallOrder[0];
    expect(budgetOrder).toBeLessThan(verifyOrder);
    expect(mockCheckEmailSignInEligibility).not.toHaveBeenCalled();
    expect(mockCreateSignInCode).not.toHaveBeenCalled();
    expect(mockSendSignInCodeEmail).not.toHaveBeenCalled();
  });

  it('refuses a present, malformed admission proof without calling the verifier', async () => {
    const response = await POST(
      createRequest({ email: 'user@example.com', admission: { platform: 'web' } })
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'ADMISSION_REQUIRED',
    });
    expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
    expect(mockCheckEmailSignInEligibility).not.toHaveBeenCalled();
    expect(mockCreateSignInCode).not.toHaveBeenCalled();
    expect(mockSendSignInCodeEmail).not.toHaveBeenCalled();
  });

  it('answers a retryable 503 when admission verification is unavailable', async () => {
    mockVerifyAdmissionAsync.mockRejectedValue(new Error('provider down'));

    const response = await POST(
      createRequest({ email: 'user@example.com', admission: VALID_ADMISSION })
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'ADMISSION_UNAVAILABLE',
    });
    expect(mockCheckEmailSignInEligibility).not.toHaveBeenCalled();
    expect(mockCreateSignInCode).not.toHaveBeenCalled();
    expect(mockSendSignInCodeEmail).not.toHaveBeenCalled();
  });

  it('answers a retryable 503 when the Play Integrity decode budget is exhausted', async () => {
    mockVerifyAdmissionAsync.mockRejectedValue(new PlayIntegrityDecodeBudgetExhaustedError(42));

    const response = await POST(
      createRequest({ email: 'user@example.com', admission: VALID_ADMISSION })
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'ADMISSION_UNAVAILABLE',
    });
    expect(mockCheckEmailSignInEligibility).not.toHaveBeenCalled();
    expect(mockCreateSignInCode).not.toHaveBeenCalled();
    expect(mockSendSignInCodeEmail).not.toHaveBeenCalled();
    // Exhausted decode budget is its own retryable fault, not a generic
    // provider outage reported to Sentry as unavailable.
    expect(mockCaptureMessage).not.toHaveBeenCalledWith('native_admission_unavailable');
  });

  it('forwards the platform caller address and maps per-caller Play Integrity cap breaches to 429', async () => {
    mockVerifyAdmissionAsync.mockRejectedValue(new PlayIntegrityCallerRateLimitError(3600));

    const request = new NextRequest('http://localhost:3000/api/auth/native/otp', {
      method: 'POST',
      body: JSON.stringify({ email: 'user@example.com', admission: VALID_ADMISSION }),
      headers: {
        'Content-Type': 'application/json',
        'x-vercel-forwarded-for': '203.0.113.9, 10.0.0.1',
      },
    });
    const response = await POST(request);

    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('3600');
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'SIGNUP-RATE-LIMITED',
    });
    expect(mockVerifyAdmissionAsync).toHaveBeenCalledWith(VALID_ADMISSION, {
      callerAddress: '203.0.113.9',
    });
    expect(mockCheckEmailSignInEligibility).not.toHaveBeenCalled();
    expect(mockCreateSignInCode).not.toHaveBeenCalled();
    expect(mockSendSignInCodeEmail).not.toHaveBeenCalled();
    expect(mockCaptureMessage).not.toHaveBeenCalledWith('native_admission_unavailable');
  });

  it('admits proofless clients and counts it when admission is absent', async () => {
    const response = await POST(createRequest({ email: 'user@example.com' }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      challengeId: 'c0000000-0000-0000-0000-000000000001',
    });
    expect(mockVerifyAdmissionAsync).not.toHaveBeenCalled();
    expect(mockCountAdmissionCondition).toHaveBeenCalledWith('native_otp_without_admission');
    expect(mockSendSignInCodeEmail).toHaveBeenCalledWith('user@example.com', '123456');
  });

  it('returns 200 { success: true, challengeId } and sends the code by email', async () => {
    const response = await POST(createRequest({ email: 'user@example.com' }));
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.challengeId).toBe('c0000000-0000-0000-0000-000000000001');
    expect(mockCreateSignInCode).toHaveBeenCalledWith('user@example.com');
    expect(mockSendSignInCodeEmail).toHaveBeenCalledWith('user@example.com', '123456');
  });

  it('issues and delivers the code to the same lowercased address, keeping the plus suffix', async () => {
    await POST(createRequest({ email: 'Alias+News@Example.com' }));

    expect(mockCreateSignInCode).toHaveBeenCalledWith('alias+news@example.com');
    expect(mockSendSignInCodeEmail).toHaveBeenCalledWith('alias+news@example.com', '123456');
  });

  it('checks eligibility before issuing a code', async () => {
    await POST(createRequest({ email: 'user@example.com' }));

    expect(mockCheckEmailSignInEligibility).toHaveBeenCalledWith(
      'user@example.com',
      expect.any(NextRequest),
      { sendBudgetAlreadyChecked: true }
    );
  });

  it('passes through eligibility failure status and body verbatim', async () => {
    mockCheckEmailSignInEligibility.mockResolvedValue({
      ok: false,
      status: 429,
      errorCode: 'SIGNUP-RATE-LIMITED',
      body: { success: false, error: 'Rate limit exceeded. Please try again later.' },
    });

    const response = await POST(createRequest({ email: 'user@example.com' }));
    const data = await response.json();

    expect(response.status).toBe(429);
    expect(data).toEqual({ success: false, error: 'SIGNUP-RATE-LIMITED' });
    expect(mockCreateSignInCode).not.toHaveBeenCalled();
    expect(mockSendSignInCodeEmail).not.toHaveBeenCalled();
  });

  it('keeps signup-only email rejection opaque to prevent account enumeration', async () => {
    mockCheckEmailSignInEligibility.mockResolvedValue({
      ok: false,
      status: 400,
      errorCode: 'INVALID_EMAIL',
      body: { success: false, error: 'Email addresses with + aliases are not allowed.' },
    });

    const response = await POST(createRequest({ email: 'New+Alias@Example.com' }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      challengeId: 'c0000000-0000-0000-0000-000000000001',
    });
    expect(mockCreateSignInCode).toHaveBeenCalledWith('new+alias@example.com', { decoy: true });
    expect(mockSendSignInCodeEmail).not.toHaveBeenCalled();
  });

  it('delivers a real code to a new address while email signups are disabled', async () => {
    mockCheckEmailSignInEligibility.mockResolvedValue({
      ok: false,
      status: 403,
      errorCode: 'EMAIL-SIGNUP-DISABLED',
      body: { success: false, error: 'EMAIL-SIGNUP-DISABLED' },
    });

    const response = await POST(createRequest({ email: 'new@example.com' }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      challengeId: 'c0000000-0000-0000-0000-000000000001',
    });
    expect(mockSendSignInCodeEmail).toHaveBeenCalledWith('new@example.com', '123456');
  });

  it('returns opaque 200 with a challengeId for a blocked domain', async () => {
    mockCheckEmailSignInEligibility.mockResolvedValue({
      ok: false,
      status: 403,
      errorCode: 'BLOCKED',
      body: { success: false, error: 'BLOCKED' },
    });

    const response = await POST(createRequest({ email: 'user@blocked.example.com' }));

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.success).toBe(true);
    expect(data.challengeId).toMatch(UUID_REGEX);
    expect(mockCreateSignInCode).toHaveBeenCalledWith('user@blocked.example.com', { decoy: true });
    expect(mockSendSignInCodeEmail).not.toHaveBeenCalled();
  });

  it('returns identical body shape for blocked domain and eligible email', async () => {
    // Eligible response
    const eligibleResponse = await POST(createRequest({ email: 'eligible@example.com' }));
    const eligibleData = await eligibleResponse.json();

    // BLOCKED response
    mockCheckEmailSignInEligibility.mockResolvedValue({
      ok: false,
      status: 403,
      errorCode: 'BLOCKED',
      body: { success: false, error: 'BLOCKED' },
    });
    const blockedResponse = await POST(createRequest({ email: 'blocked@example.com' }));
    const blockedData = await blockedResponse.json();

    expect(eligibleResponse.status).toBe(200);
    expect(blockedResponse.status).toBe(200);
    expect(eligibleData).toHaveProperty('success', true);
    expect(eligibleData).toHaveProperty('challengeId');
    expect(blockedData).toHaveProperty('success', true);
    expect(blockedData).toHaveProperty('challengeId');
    expect(eligibleData.challengeId).toMatch(UUID_REGEX);
    expect(blockedData.challengeId).toMatch(UUID_REGEX);
  });

  it('allows a grandfathered user on a blocked TLD to sign in', async () => {
    // Grandfathered users have existingUser: true in domain eligibility,
    // which means checkEmailSignInEligibility returns { ok: true } even on a blocked TLD.
    mockCheckEmailSignInEligibility.mockResolvedValue({ ok: true });

    const response = await POST(createRequest({ email: 'existing@example.com' }));
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.challengeId).toBe('c0000000-0000-0000-0000-000000000001');
    expect(mockCreateSignInCode).toHaveBeenCalledWith('existing@example.com');
    expect(mockSendSignInCodeEmail).toHaveBeenCalled();
  });

  it('returns indistinguishable status and body shape for blocked and grandfathered .zzz addresses', async () => {
    // Blocked .zzz address — challenge stored, no email sent
    mockCheckEmailSignInEligibility.mockResolvedValue({
      ok: false,
      status: 403,
      errorCode: 'BLOCKED',
      body: { success: false, error: 'BLOCKED' },
    });
    const blockedResponse = await POST(createRequest({ email: 'user@blocked.zzz' }));
    const blockedData = await blockedResponse.json();

    expect(blockedResponse.status).toBe(200);
    expect(blockedData.success).toBe(true);
    expect(blockedData.challengeId).toMatch(UUID_REGEX);
    expect(mockCreateSignInCode).toHaveBeenCalledWith('user@blocked.zzz', { decoy: true });
    expect(mockSendSignInCodeEmail).not.toHaveBeenCalled();

    // Grandfathered .zzz address (existingUser: true) — real code issued, real email sent
    mockCheckEmailSignInEligibility.mockResolvedValue({ ok: true });
    const grandfatheredResponse = await POST(createRequest({ email: 'grandfathered@example.zzz' }));
    const grandfatheredData = await grandfatheredResponse.json();

    expect(grandfatheredResponse.status).toBe(200);
    expect(grandfatheredData.success).toBe(true);
    expect(grandfatheredData.challengeId).toBe('c0000000-0000-0000-0000-000000000001');
    expect(mockCreateSignInCode).toHaveBeenCalledWith('grandfathered@example.zzz');
    expect(mockSendSignInCodeEmail).toHaveBeenCalled();

    // Status and body shape equality — an observer cannot distinguish the two cases
    expect(blockedResponse.status).toBe(grandfatheredResponse.status);
    expect(typeof blockedData.success).toBe(typeof grandfatheredData.success);
    expect(typeof blockedData.challengeId).toBe(typeof grandfatheredData.challengeId);
  });

  it('preserves SSO_ERROR with ssoOrganizationId', async () => {
    mockCheckEmailSignInEligibility.mockResolvedValue({
      ok: false,
      status: 403,
      errorCode: 'SSO_ERROR',
      body: {
        success: false,
        error: 'Sign in with your organization SSO provider.',
        ssoOrganizationId: 'org_abc123',
      },
    });

    const response = await POST(createRequest({ email: 'user@sso.example.com' }));
    const data = await response.json();

    expect(response.status).toBe(403);
    expect(data).toEqual({
      success: false,
      error: 'SSO_ERROR',
      ssoOrganizationId: 'org_abc123',
    });
  });

  it('reports delivery failure and deletes the unusable code', async () => {
    mockSendSignInCodeEmail.mockResolvedValue({
      sent: false,
      reason: 'provider_not_configured',
    });

    const response = await POST(createRequest({ email: 'user@example.com' }));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ success: false, error: 'EMAIL_DELIVERY_FAILED' });
    expect(mockDeleteSignInCode).toHaveBeenCalledWith('user@example.com', '123456');
  });

  it('handles a rejected email send by reporting a sanitized error and deleting the unusable code', async () => {
    const email = 'user@example.com';
    mockSendSignInCodeEmail.mockRejectedValue(
      new Error(`Mailgun delivery to ${email} failed for code 123456`)
    );

    const response = await POST(createRequest({ email }));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ success: false, error: 'EMAIL_DELIVERY_FAILED' });
    expect(mockDeleteSignInCode).toHaveBeenCalledWith(email, '123456');
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const [reportedError, context] = mockCaptureException.mock.calls[0];
    expect(reportedError).toBeInstanceOf(Error);
    const message = (reportedError as Error).message;
    expect(message).not.toContain(email);
    expect(message).not.toContain('123456');
    expect(message).toContain('[redacted]');
    expect(context).toEqual({
      tags: { route: '/api/auth/native/otp', operation: 'send_sign_in_code_email' },
    });
  });

  it('returns an identical success body whether or not the user exists (anti-enumeration)', async () => {
    const existingUserResponse = await POST(createRequest({ email: 'exists@example.com' }));
    const newUserResponse = await POST(createRequest({ email: 'new@example.com' }));

    expect(await existingUserResponse.json()).toEqual(await newUserResponse.json());
    expect(existingUserResponse.status).toBe(newUserResponse.status);
  });

  it('returns 400 for an invalid body', async () => {
    const response = await POST(createRequest({ email: 'not-an-email' }));
    const data = await response.json();

    expect(response.status).toBe(400);
    expect(data).toEqual({ success: false, error: 'INVALID_REQUEST' });
    expect(mockCheckEmailSignInEligibility).not.toHaveBeenCalled();
  });

  it('returns 400 for a missing email', async () => {
    const response = await POST(createRequest({}));
    const data = await response.json();

    expect(response.status).toBe(400);
    expect(data).toEqual({ success: false, error: 'INVALID_REQUEST' });
  });

  it('returns 400 for malformed JSON', async () => {
    const response = await POST(createMalformedRequest());

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ success: false, error: 'INVALID_REQUEST' });
  });

  describe('timing floor', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('enforces the 250 ms floor on the eligible branch', async () => {
      let resolved = false;
      const promise = POST(createRequest({ email: 'user@example.com' }));
      void promise.then(() => {
        resolved = true;
      });

      // Drain non-timer async work — the promise must still be pending
      // because setTimeout has not fired.
      await Promise.resolve();
      expect(resolved).toBe(false);

      // At 249 ms the floor has not expired.
      await jest.advanceTimersByTimeAsync(249);
      expect(resolved).toBe(false);

      // At 250 ms the floor expires and the response resolves.
      await jest.advanceTimersByTimeAsync(1);
      const response = await promise;

      expect(resolved).toBe(true);
      expect(response.status).toBe(200);
    });

    it('enforces the 250 ms floor on the blocked branch', async () => {
      mockCheckEmailSignInEligibility.mockResolvedValue({
        ok: false,
        status: 403,
        errorCode: 'BLOCKED',
        body: { success: false, error: 'BLOCKED' },
      });

      let resolved = false;
      const promise = POST(createRequest({ email: 'blocked@example.com' }));
      void promise.then(() => {
        resolved = true;
      });

      await Promise.resolve();
      expect(resolved).toBe(false);

      await jest.advanceTimersByTimeAsync(249);
      expect(resolved).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      const response = await promise;

      expect(resolved).toBe(true);
      expect(response.status).toBe(200);
    });

    it('enforces the 250 ms floor on the 400 invalid-body branch', async () => {
      let resolved = false;
      const promise = POST(createRequest({ email: 'not-an-email' }));
      void promise.then(() => {
        resolved = true;
      });

      await Promise.resolve();
      expect(resolved).toBe(false);

      await jest.advanceTimersByTimeAsync(249);
      expect(resolved).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      const response = await promise;

      expect(resolved).toBe(true);
      expect(response.status).toBe(400);
    });

    it('enforces the floor on the SSO_ERROR branch', async () => {
      mockCheckEmailSignInEligibility.mockResolvedValue({
        ok: false,
        status: 403,
        errorCode: 'SSO_ERROR',
        body: {
          success: false,
          error: 'Sign in with your organization SSO provider.',
          ssoOrganizationId: 'org_abc123',
        },
      });

      let resolved = false;
      const promise = POST(createRequest({ email: 'user@sso.example.com' }));
      void promise.then(() => {
        resolved = true;
      });

      await Promise.resolve();
      expect(resolved).toBe(false);

      await jest.advanceTimersByTimeAsync(249);
      expect(resolved).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      const response = await promise;

      expect(resolved).toBe(true);
      expect(response.status).toBe(403);
    });

    it('enforces the floor on the email delivery failure branch', async () => {
      mockSendSignInCodeEmail.mockResolvedValue({ sent: false, reason: 'provider_not_configured' });

      let resolved = false;
      const promise = POST(createRequest({ email: 'user@example.com' }));
      void promise.then(() => {
        resolved = true;
      });

      await Promise.resolve();
      expect(resolved).toBe(false);

      await jest.advanceTimersByTimeAsync(249);
      expect(resolved).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      const response = await promise;

      expect(resolved).toBe(true);
      expect(response.status).toBe(500);
    });

    it('enforces the floor when the email send rejects', async () => {
      mockSendSignInCodeEmail.mockRejectedValue(new Error('mail provider unavailable'));

      let resolved = false;
      const promise = POST(createRequest({ email: 'user@example.com' }));
      void promise.then(() => {
        resolved = true;
      });

      await Promise.resolve();
      expect(resolved).toBe(false);

      await jest.advanceTimersByTimeAsync(249);
      expect(resolved).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      const response = await promise;

      expect(resolved).toBe(true);
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ success: false, error: 'EMAIL_DELIVERY_FAILED' });
    });
  });
});
