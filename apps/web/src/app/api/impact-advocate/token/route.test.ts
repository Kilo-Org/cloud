import { NextRequest, NextResponse } from 'next/server';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { insert: jest.fn() },
}));
jest.mock('@kilocode/db/schema', () => ({
  referral_codes: { kilo_user_id: 'kilo_user_id' },
}));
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
  countryCodeFromHeaders: jest.fn(),
  localeFromHeaders: jest.fn(),
  queueImpactAdvocateSelfRegistration: jest.fn(),
}));

import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  getUserFromAuth,
  getUserFromSessionForCredentialIssuance,
} from '@kilocode/web-shared/lib/user/server';
import { ImpactReferralProduct } from '@kilocode/db/schema-types';
import {
  getImpactAdvocateProgramKeyForProduct,
  getImpactAdvocateWidgetId,
  issueImpactAdvocateVerifiedAccessToken,
} from '@/lib/impact/advocate';
import {
  countryCodeFromHeaders,
  localeFromHeaders,
  queueImpactAdvocateSelfRegistration,
} from '@/lib/impact/referral';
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
const mockInsert = jest.mocked(db.insert);
const mockProgramKey = jest.mocked(getImpactAdvocateProgramKeyForProduct);
const mockWidgetId = jest.mocked(getImpactAdvocateWidgetId);
const mockIssueToken = jest.mocked(issueImpactAdvocateVerifiedAccessToken);
const mockQueueSelfRegistration = jest.mocked(queueImpactAdvocateSelfRegistration);
const mockLocale = jest.mocked(localeFromHeaders);
const mockCountryCode = jest.mocked(countryCodeFromHeaders);

function authFailure(status: number, headers?: HeadersInit) {
  return {
    user: null,
    authFailedResponse: NextResponse.json(
      { success: false, error: status === 403 ? 'Forbidden' : 'Unauthorized' },
      { status, headers }
    ),
  } as never;
}

function authenticated(overrides: Record<string, unknown> = {}) {
  return { user: { ...user, ...overrides }, authFailedResponse: null } as never;
}

describe('GET /api/impact-advocate/token', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    const onConflictDoNothing = jest.fn().mockResolvedValue(undefined);
    const values = jest.fn().mockReturnValue({ onConflictDoNothing });
    mockInsert.mockReturnValue({ values } as never);
    mockDefaultAuth.mockResolvedValue(authenticated());
    mockProgramKey.mockReturnValue('KiloPass' as never);
    mockWidgetId.mockReturnValue('widget-1' as never);
    mockIssueToken.mockResolvedValue('verified-access-token' as never);
    mockLocale.mockReturnValue('de');
    mockCountryCode.mockReturnValue('DE');
    mockQueueSelfRegistration.mockResolvedValue(undefined as never);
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
      expect(mockInsert).toHaveBeenCalledTimes(1);
      expect(mockIssueToken).toHaveBeenCalledTimes(1);
      expect(mockQueueSelfRegistration).toHaveBeenCalledWith({
        programKey: 'KiloPass',
        user,
        locale: 'de',
        countryCode: 'DE',
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects unauthenticated requests with 401', async () => {
    const response = await GET(new NextRequest(TOKEN_URL));

    expect(response.status).toBe(401);
    expect(mockIssueToken).not.toHaveBeenCalled();
    expect(mockInsert).not.toHaveBeenCalled();
    expect(mockQueueSelfRegistration).not.toHaveBeenCalled();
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
      expect(mockInsert).not.toHaveBeenCalled();
      expect(mockQueueSelfRegistration).not.toHaveBeenCalled();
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
    expect(mockInsert).not.toHaveBeenCalled();
    expect(mockQueueSelfRegistration).not.toHaveBeenCalled();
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
    expect(mockInsert).not.toHaveBeenCalled();
    expect(mockQueueSelfRegistration).not.toHaveBeenCalled();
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
    expect(mockInsert).not.toHaveBeenCalled();
    expect(mockQueueSelfRegistration).not.toHaveBeenCalled();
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
    expect(mockInsert).not.toHaveBeenCalled();
    expect(mockQueueSelfRegistration).not.toHaveBeenCalled();
  });

  it('starts referral code and self-registration preparation concurrently', async () => {
    const insertStarted = Promise.withResolvers<void>();
    const insertGate = Promise.withResolvers<void>();
    const queueStarted = Promise.withResolvers<void>();
    const queueGate = Promise.withResolvers<void>();
    const onConflictDoNothing = jest.fn().mockImplementation(async () => {
      insertStarted.resolve();
      await insertGate.promise;
    });
    mockInsert.mockReturnValueOnce({
      values: jest.fn().mockReturnValue({ onConflictDoNothing }),
    } as never);
    mockQueueSelfRegistration.mockImplementationOnce(async () => {
      queueStarted.resolve();
      await queueGate.promise;
    });

    const responsePromise = GET(
      new NextRequest(TOKEN_URL, {
        headers: { cookie: 'kilocode-session=session-cookie' },
      })
    );
    try {
      await insertStarted.promise;
      expect(mockQueueSelfRegistration).toHaveBeenCalledTimes(1);
      await queueStarted.promise;
    } finally {
      insertGate.resolve();
      queueGate.resolve();
    }

    const response = await responsePromise;
    expect(response.status).toBe(200);
  });

  it('returns 503 when referral preparation fails', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockQueueSelfRegistration.mockRejectedValueOnce(new Error('queue unavailable'));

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
