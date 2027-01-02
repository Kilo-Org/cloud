import { NextRequest, NextResponse } from 'next/server';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
  getUserFromAuth: jest.fn(),
}));
jest.mock('@/lib/impact/advocate', () => ({
  IMPACT_ADVOCATE_VERIFIED_ACCESS_TOKEN_TTL_SECONDS: 3600,
  getImpactAdvocateProgramKeyForProduct: jest.fn(),
  getImpactAdvocateWidgetId: jest.fn(),
  issueImpactAdvocateVerifiedAccessToken: jest.fn(),
}));
jest.mock('@/lib/impact/referral', () => ({
  prepareImpactAdvocateReferralSharing: jest.fn(),
}));

import {
  type GetAuthResponse,
  getUserFromAuth,
  getUserFromSessionForCredentialIssuance,
} from '@kilocode/web-shared/lib/user/server';
import type { FailureResult } from '@kilocode/web-shared/lib/maybe-result';
import { ImpactAdvocateProgramKey, ImpactReferralProduct } from '@kilocode/db/schema-types';
import {
  getImpactAdvocateProgramKeyForProduct,
  getImpactAdvocateWidgetId,
  issueImpactAdvocateVerifiedAccessToken,
} from '@/lib/impact/advocate';
import { prepareImpactAdvocateReferralSharing } from '@/lib/impact/referral';
import { GET } from './route';

const TOKEN_URL = 'https://app.example.test/api/impact-advocate/token?product=kilo_pass';

const user = {
  id: 'user-1',
  google_user_email: 'user@example.test',
  google_user_name: 'Impact User',
  is_bot: false,
};

const mockSession = jest.mocked(getUserFromSessionForCredentialIssuance);
const mockDefaultAuth = jest.mocked(getUserFromAuth);
const mockProgramKey = jest.mocked(getImpactAdvocateProgramKeyForProduct);
const mockWidgetId = jest.mocked(getImpactAdvocateWidgetId);
const mockIssueToken = jest.mocked(issueImpactAdvocateVerifiedAccessToken);
const mockPrepareReferralSharing = jest.mocked(prepareImpactAdvocateReferralSharing);

function authFailure(status: number, headers?: HeadersInit): GetAuthResponse {
  return {
    user: null,
    authFailedResponse: NextResponse.json<FailureResult<string>>(
      { success: false, error: status === 403 ? 'Forbidden' : 'Unauthorized' },
      { status, headers }
    ),
  };
}

function authenticated(overrides: Record<string, unknown> = {}) {
  return { user: { ...user, ...overrides }, authFailedResponse: null } as never;
}

describe('GET /api/impact-advocate/token', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDefaultAuth.mockResolvedValue(authenticated());
    mockProgramKey.mockReturnValue(ImpactAdvocateProgramKey.KiloPass);
    mockWidgetId.mockReturnValue('widget-1');
    mockIssueToken.mockResolvedValue('verified-access-token');
    mockPrepareReferralSharing.mockResolvedValue(undefined);
    mockSession.mockImplementation(async options => {
      const headers = options?.requestHeaders;
      if (headers?.has('authorization')) return authFailure(401);
      if (headers?.has('cookie')) return authenticated();
      return authFailure(401);
    });
  });

  it('issues a non-cached token for a valid human browser session and queues self-registration', async () => {
    jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00.123Z') });
    try {
      const response = await GET(
        new NextRequest(TOKEN_URL, {
          headers: { cookie: 'kilocode-session=session-cookie', 'x-locale': 'de' },
        })
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual({
        token: 'verified-access-token',
        widgetId: 'widget-1',
        expiresAt: '2026-01-01T01:00:00.000Z',
        expiresIn: 3600,
      });
      expect(mockSession).toHaveBeenCalledWith({ requestHeaders: expect.any(Headers) });
      expect(mockDefaultAuth).not.toHaveBeenCalled();
      expect(mockIssueToken).toHaveBeenCalledTimes(1);
      expect(mockPrepareReferralSharing).toHaveBeenCalledWith({
        programKey: ImpactAdvocateProgramKey.KiloPass,
        user,
        headers: expect.any(Headers),
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects unauthenticated requests with 401', async () => {
    const response = await GET(new NextRequest(TOKEN_URL));

    expect(response.status).toBe(401);
    expect(mockIssueToken).not.toHaveBeenCalled();
    expect(mockPrepareReferralSharing).not.toHaveBeenCalled();
  });

  const bearerHeaderCases: Record<string, string>[] = [
    { authorization: 'Bearer org-scoped-token' },
    { authorization: 'Bearer personal-api-token' },
    { authorization: '' },
    { authorization: 'Bearer org-scoped-token', cookie: 'kilocode-session=session-cookie' },
  ];

  it.each(bearerHeaderCases)(
    'rejects requests carrying an Authorization header with 401: %j',
    async headers => {
      const response = await GET(new NextRequest(TOKEN_URL, { headers }));

      expect(response.status).toBe(401);
      expect(mockSession).toHaveBeenCalledWith({ requestHeaders: expect.any(Headers) });
      expect(mockDefaultAuth).not.toHaveBeenCalled();
      expect(mockIssueToken).not.toHaveBeenCalled();
      expect(mockPrepareReferralSharing).not.toHaveBeenCalled();
    }
  );

  it('rejects bot accounts with 403 before minting or mutating referral state', async () => {
    mockSession.mockResolvedValueOnce(authenticated({ is_bot: true }));

    const response = await GET(
      new NextRequest(TOKEN_URL, {
        headers: { cookie: 'kilocode-session=bot-session' },
      })
    );

    expect(response.status).toBe(403);
    expect(mockIssueToken).not.toHaveBeenCalled();
    expect(mockPrepareReferralSharing).not.toHaveBeenCalled();
  });

  it('propagates a blocked account refusal without minting or mutating state', async () => {
    mockSession.mockResolvedValueOnce(authFailure(403));

    const response = await GET(
      new NextRequest(TOKEN_URL, {
        headers: { cookie: 'kilocode-session=session-cookie' },
      })
    );

    expect(response.status).toBe(403);
    expect(mockIssueToken).not.toHaveBeenCalled();
    expect(mockPrepareReferralSharing).not.toHaveBeenCalled();
  });

  it('propagates an unavailable session check including Retry-After', async () => {
    mockSession.mockResolvedValueOnce(authFailure(503, { 'Retry-After': '30' }));

    const response = await GET(
      new NextRequest(TOKEN_URL, {
        headers: { cookie: 'kilocode-session=session-cookie' },
      })
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('30');
    expect(mockIssueToken).not.toHaveBeenCalled();
    expect(mockPrepareReferralSharing).not.toHaveBeenCalled();
  });

  it('rejects unsupported products with 400 before minting or mutating state', async () => {
    const response = await GET(
      new NextRequest('https://app.example.test/api/impact-advocate/token?product=kiloclaw', {
        headers: { cookie: 'kilocode-session=session-cookie' },
      })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Unsupported Impact Advocate product' });
    expect(mockProgramKey).not.toHaveBeenCalled();
    expect(mockIssueToken).not.toHaveBeenCalled();
    expect(mockPrepareReferralSharing).not.toHaveBeenCalled();
  });

  it('redacts bound query params and canary emails from a Drizzle failure', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const canaryEmail = 'canary.drizzle@example.com';
    const otherBoundValue = 'canary-bound-value-9f2c';
    const queryError = Object.assign(new Error('Failed query'), {
      query: 'insert into impact_advocate_participants values ($1, $2, $3)',
      params: [canaryEmail, otherBoundValue, canaryEmail],
      cause: new Error(`duplicate key for ${canaryEmail}`),
    });
    mockPrepareReferralSharing.mockRejectedValueOnce(queryError);

    const response = await GET(
      new NextRequest(TOKEN_URL, {
        headers: { cookie: 'kilocode-session=session-cookie' },
      })
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'Referral sharing is temporarily unavailable',
    });
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(consoleErrorSpy.mock.calls[0]);
    expect(logged).toContain('params: [redacted]');
    expect(logged).not.toContain(canaryEmail);
    expect(logged).not.toContain(otherBoundValue);
    consoleErrorSpy.mockRestore();
  });

  it('redacts the user email, differently cased variants, and unrelated emails from plain errors', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const unrelatedEmail = 'unrelated.person@example.com';
    mockSession.mockResolvedValueOnce(
      authenticated({ google_user_email: 'Canary.User@Example.COM' })
    );
    mockPrepareReferralSharing.mockRejectedValueOnce(
      new Error(
        `failed for canary.user@example.com and CANARY.USER@EXAMPLE.COM and ${unrelatedEmail}`
      )
    );

    const response = await GET(
      new NextRequest(TOKEN_URL, {
        headers: { cookie: 'kilocode-session=session-cookie' },
      })
    );

    expect(response.status).toBe(503);
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(consoleErrorSpy.mock.calls[0]);
    expect(logged).not.toContain('canary.user@example.com');
    expect(logged).not.toContain('CANARY.USER@EXAMPLE.COM');
    expect(logged).not.toContain(unrelatedEmail);
    expect(logged).toContain('[redacted-email]');
    consoleErrorSpy.mockRestore();
  });

  it('redacts canary emails from thrown non-Error strings', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const canaryEmail = 'canary.string@example.com';
    mockPrepareReferralSharing.mockRejectedValueOnce(`${canaryEmail} rejected`);

    const response = await GET(
      new NextRequest(TOKEN_URL, {
        headers: { cookie: 'kilocode-session=session-cookie' },
      })
    );

    expect(response.status).toBe(503);
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(consoleErrorSpy.mock.calls[0]);
    expect(logged).not.toContain(canaryEmail);
    expect(logged).toContain('[redacted-email]');
    consoleErrorSpy.mockRestore();
  });

  it('returns 503 when referral preparation fails', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockPrepareReferralSharing.mockRejectedValueOnce(new Error('queue unavailable'));

    const response = await GET(
      new NextRequest(TOKEN_URL, {
        headers: { cookie: 'kilocode-session=session-cookie' },
      })
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'Referral sharing is temporarily unavailable',
    });
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '[impact-advocate-token] failed to prepare referral sharing identity',
      expect.objectContaining({ userId: 'user-1', error: 'queue unavailable' })
    );
    consoleErrorSpy.mockRestore();
  });

  it('defaults to the Kilo Pass product when none is requested', async () => {
    const response = await GET(
      new NextRequest('https://app.example.test/api/impact-advocate/token', {
        headers: { cookie: 'kilocode-session=session-cookie' },
      })
    );

    expect(response.status).toBe(200);
    expect(mockProgramKey).toHaveBeenCalledWith(ImpactReferralProduct.KiloPass);
  });
});
