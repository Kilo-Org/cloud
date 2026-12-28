import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/email', () => ({
  sendSignInCodeEmail: jest.fn(),
}));
jest.mock('@/lib/auth/email-signin-eligibility');
jest.mock('@/lib/auth/native-admission', () => ({
  ...(jest.requireActual('@/lib/auth/native-admission') as object),
  verifyAdmissionAsync: jest.fn(),
  persistAttestedKey: jest.fn(),
}));

import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { sendSignInCodeEmail } from '@kilocode/web-shared/lib/email';
import {
  checkDomainSignInEligibility,
  isSendBudgetRefused,
} from '@/lib/auth/email-signin-eligibility';
import { persistAttestedKey, verifyAdmissionAsync } from '@/lib/auth/native-admission';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { device_sessions, magic_link_tokens, type User } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { POST } from './route';

const mockGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockSendSignInCodeEmail = jest.mocked(sendSignInCodeEmail);
const mockCheckDomainSignInEligibility = jest.mocked(checkDomainSignInEligibility);
const mockIsSendBudgetRefused = jest.mocked(isSendBudgetRefused);
const mockVerifyAdmissionAsync = jest.mocked(verifyAdmissionAsync);
const mockPersistAttestedKey = jest.mocked(persistAttestedKey);

const androidPlayIntegrityPayload = `${'a'.repeat(30)}.${'b'.repeat(30)}.${'c'.repeat(30)}.${'d'.repeat(30)}.${'e'.repeat(30)}`;

const admission = {
  platform: 'android',
  kind: 'assertion',
  challenge: 'challenge',
  payload: androidPlayIntegrityPayload,
};

const EMAIL_CODE_URL = 'http://localhost:3000/api/auth/passkey/management/email-code';

function createRequest(body: unknown): NextRequest {
  return new NextRequest(EMAIL_CODE_URL, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', authorization: 'Bearer session-token' },
  });
}

describe('POST /api/auth/passkey/management/email-code', () => {
  let user: User;
  let deviceSessionId: string;

  beforeEach(async () => {
    jest.clearAllMocks();
    user = await insertTestUser({
      google_user_email: `passkey-mgmt-code-${crypto.randomUUID()}@example.com`,
    });
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: user.id })
      .returning({ id: device_sessions.id });
    deviceSessionId = session!.id;

    mockGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      credential: 'human_bearer' as never,
      deviceSessionId,
    } as never);
    mockIsSendBudgetRefused.mockResolvedValue(false);
    mockCheckDomainSignInEligibility.mockResolvedValue({ ok: true, existingUser: true } as never);
    mockVerifyAdmissionAsync.mockResolvedValue({
      ok: true,
      platform: 'android',
      kind: 'assertion',
      keyId: null,
      publicKeyPem: null,
      signCount: null,
    } as never);
    mockPersistAttestedKey.mockResolvedValue(undefined);
    mockSendSignInCodeEmail.mockResolvedValue({ sent: true });
  });

  afterEach(async () => {
    await db
      .delete(magic_link_tokens)
      .where(eq(magic_link_tokens.email, user.google_user_email.toLowerCase()));
  });

  it('issues a passkey_management purpose code for an authenticated native session', async () => {
    const response = await POST(createRequest({ admission }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ success: true, challengeId: expect.any(String) });

    const [row] = await db
      .select()
      .from(magic_link_tokens)
      .where(eq(magic_link_tokens.challenge_id, body.challengeId));
    expect(row?.purpose).toBe('passkey_management');
    expect(row?.email).toBe(user.google_user_email.toLowerCase());
    expect(mockSendSignInCodeEmail).toHaveBeenCalledWith(
      user.google_user_email.toLowerCase(),
      expect.stringMatching(/^\d{6}$/)
    );
  });

  it('rejects unauthenticated requests without issuing a code', async () => {
    mockGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }),
    } as never);

    const response = await POST(createRequest({ admission }));
    expect(response.status).toBe(401);
    expect(mockSendSignInCodeEmail).not.toHaveBeenCalled();
  });

  it('returns 429 RATE_LIMITED when send budget is refused', async () => {
    mockIsSendBudgetRefused.mockResolvedValue(true);

    const response = await POST(createRequest({ admission }));
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'RATE_LIMITED' });
    expect(mockSendSignInCodeEmail).not.toHaveBeenCalled();
  });

  it('deletes the issued passkey_management code when email delivery fails', async () => {
    mockSendSignInCodeEmail.mockResolvedValue({ sent: false, reason: 'provider_not_configured' });

    const response = await POST(createRequest({ admission }));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'EMAIL_DELIVERY_FAILED' });

    const rows = await db
      .select()
      .from(magic_link_tokens)
      .where(eq(magic_link_tokens.email, user.google_user_email.toLowerCase()));
    expect(rows).toHaveLength(0);
  });

  it('returns 403 SSO_ERROR with ssoOrganizationId when domain requires SSO', async () => {
    mockCheckDomainSignInEligibility.mockResolvedValue({
      ok: false,
      status: 403,
      errorCode: 'SSO_ERROR',
      ssoOrganizationId: 'org-sso-1',
    } as never);

    const response = await POST(createRequest({ admission }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'SSO_ERROR',
      ssoOrganizationId: 'org-sso-1',
    });
    expect(mockSendSignInCodeEmail).not.toHaveBeenCalled();
  });

  it('returns 403 ADMISSION_REQUIRED when device admission is refused', async () => {
    mockVerifyAdmissionAsync.mockResolvedValue({
      ok: false,
      errorCode: 'ADMISSION_REQUIRED',
    } as never);

    const response = await POST(createRequest({ admission }));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'ADMISSION_REQUIRED' });
    expect(mockSendSignInCodeEmail).not.toHaveBeenCalled();
  });
});
