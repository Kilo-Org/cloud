import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { device_auth_requests, kilocode_users, type User } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));

const mockGetStytchStatus = jest.fn();
const mockHandleSignupPromotion = jest.fn();
jest.mock('@/lib/stytch', () => ({
  getStytchStatus: (...args: unknown[]) => mockGetStytchStatus(...args),
  handleSignupPromotion: (...args: unknown[]) => mockHandleSignupPromotion(...args),
}));

const mockLookupCampaignBySlug = jest.fn();
jest.mock('@/lib/credit-campaigns', () => ({
  ...jest.requireActual('@/lib/credit-campaigns-shared'),
  lookupCampaignBySlug: (...args: unknown[]) => mockLookupCampaignBySlug(...args),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const USER = { id: 'user-1', google_user_email: 'user@example.com' } as User;

function makeRequest(body: unknown, headers: Record<string, string | undefined> = {}) {
  const merged: Record<string, string> = {
    host: 'app.kilo.ai',
    origin: 'https://app.kilo.ai',
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/json',
  };
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return new NextRequest('https://app.kilo.ai/api/auth/account-verification', {
    method: 'POST',
    headers: merged,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function authenticated() {
  return { user: USER, authFailedResponse: null } as never;
}

describe('POST /api/auth/account-verification', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUserFromAuth.mockResolvedValue(authenticated());
    mockGetStytchStatus.mockResolvedValue({ status: true, isFirstValidation: false });
    mockHandleSignupPromotion.mockResolvedValue(undefined);
    mockLookupCampaignBySlug.mockResolvedValue({ slug: 'summit', id: 1 });
  });

  it.each<[string, Record<string, string | undefined>]>([
    ['cross-origin Origin header', { origin: 'https://evil.example' }],
    [
      'cross-site Origin and Sec-Fetch-Site',
      { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    ],
    ['contradictory Sec-Fetch-Site cross-site', { 'sec-fetch-site': 'cross-site' }],
    ['sibling subdomain Sec-Fetch-Site same-site', { 'sec-fetch-site': 'same-site' }],
    ['direct Sec-Fetch-Site none', { 'sec-fetch-site': 'none' }],
    ['missing both Origin and Sec-Fetch-Site', { origin: undefined, 'sec-fetch-site': undefined }],
  ])('rejects %s with 403 and never authenticates or calls Stytch', async (_label, headers) => {
    const response = await POST(makeRequest({ telemetryId: 'telemetry-1' }, headers));

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'INVALID_ORIGIN' });
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
    expect(mockGetStytchStatus).not.toHaveBeenCalled();
    expect(mockHandleSignupPromotion).not.toHaveBeenCalled();
  });

  it('returns the auth failure response with no-store when unauthenticated', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    } as never);

    const response = await POST(makeRequest({ telemetryId: 'telemetry-1' }));

    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockGetStytchStatus).not.toHaveBeenCalled();
  });

  it('refuses blocked accounts with 403 and never calls Stytch or signup promotion', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { ...USER, blocked_at: '2026-01-01T00:00:00.000Z' } as User,
      authFailedResponse: null,
    } as never);

    const response = await POST(makeRequest({ telemetryId: 'telemetry-1' }));

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'ACCOUNT_BLOCKED' });
    expect(mockGetStytchStatus).not.toHaveBeenCalled();
    expect(mockHandleSignupPromotion).not.toHaveBeenCalled();
  });

  it('returns 400 for missing/invalid telemetryId and never calls Stytch', async () => {
    expect((await POST(makeRequest({}))).status).toBe(400);
    expect((await POST(makeRequest({ telemetryId: '' }))).status).toBe(400);
    expect((await POST(makeRequest({ telemetryId: 123 }))).status).toBe(400);
    expect((await POST(makeRequest('not-json'))).status).toBe(400);
    expect(mockGetStytchStatus).not.toHaveBeenCalled();
  });

  it('returns 400 for an invalid callbackPath', async () => {
    const response = await POST(
      makeRequest({ telemetryId: 'telemetry-1', callbackPath: 'https://evil.example/phish' })
    );

    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockGetStytchStatus).not.toHaveBeenCalled();
  });

  it('forwards request headers to Stytch and returns the resolved relative redirectUrl', async () => {
    const request = makeRequest(
      { telemetryId: 'telemetry-1', callbackPath: '/get-started' },
      { 'x-forwarded-for': '203.0.113.5', 'user-agent': 'test-agent' }
    );

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: true, redirectUrl: '/get-started' });
    expect(mockGetStytchStatus).toHaveBeenCalledWith(USER, 'telemetry-1', request.headers);
    const forwardedHeaders = mockGetStytchStatus.mock.calls[0]?.[2] as Headers | undefined;
    expect(forwardedHeaders).toBe(request.headers);
    expect(forwardedHeaders?.get('x-forwarded-for')).toBe('203.0.113.5');
    expect(mockHandleSignupPromotion).toHaveBeenCalledWith(USER, true, null);
  });

  it('returns a null redirectUrl when stytchStatus is null', async () => {
    mockGetStytchStatus.mockResolvedValue({ status: null, isFirstValidation: false });

    const response = await POST(makeRequest({ telemetryId: 'unknown-telemetry' }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: null, redirectUrl: null });
    expect(mockHandleSignupPromotion).toHaveBeenCalledWith(USER, false, null);
  });

  it('wraps app-claimed callback paths in the handoff interstitial', async () => {
    const response = await POST(
      makeRequest({ telemetryId: 'telemetry-1', callbackPath: '/organizations/some-org-id' })
    );

    expect(await response.json()).toEqual({
      status: true,
      redirectUrl: '/users/continue?to=%2Forganizations%2Fsome-org-id',
    });
  });

  it('attributes an openclaw signup on first validation', async () => {
    mockGetStytchStatus.mockResolvedValue({ status: true, isFirstValidation: true });
    await db.delete(device_auth_requests).where(eq(device_auth_requests.user_code, 'ABCD-1234'));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, USER.id));
    await insertTestUser({ id: USER.id });
    await db.insert(device_auth_requests).values({
      user_code: 'ABCD-1234',
      status: 'pending',
      expires_at: new Date(Date.now() + 600_000).toISOString(),
    });

    const response = await POST(
      makeRequest({
        telemetryId: 'telemetry-1',
        callbackPath: '/openclaw-advisor?code=ABCD-1234',
      })
    );

    expect(await response.json()).toEqual({
      status: true,
      redirectUrl: '/openclaw-advisor?code=ABCD-1234',
    });
    expect(mockHandleSignupPromotion).toHaveBeenCalledWith(USER, true, {
      kind: 'openclaw-security-advisor',
    });
    await db.delete(device_auth_requests).where(eq(device_auth_requests.user_code, 'ABCD-1234'));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, USER.id));
  });

  it('attributes a credit campaign and strips /c/ callbacks from the redirect', async () => {
    mockGetStytchStatus.mockResolvedValue({ status: true, isFirstValidation: true });

    const response = await POST(
      makeRequest({ telemetryId: 'telemetry-1', callbackPath: '/c/summit' })
    );

    expect(await response.json()).toEqual({ status: true, redirectUrl: '/get-started' });
    expect(mockLookupCampaignBySlug).toHaveBeenCalledWith('summit');
    expect(mockHandleSignupPromotion).toHaveBeenCalledWith(USER, true, {
      kind: 'credit-campaign',
      slug: 'summit',
    });
  });

  it('strips malformed /c/ callbacks without attributing them', async () => {
    mockGetStytchStatus.mockResolvedValue({ status: true, isFirstValidation: true });

    const response = await POST(
      makeRequest({ telemetryId: 'telemetry-1', callbackPath: '/c/Summit' })
    );

    expect(await response.json()).toEqual({ status: true, redirectUrl: '/get-started' });
    expect(mockLookupCampaignBySlug).not.toHaveBeenCalled();
    expect(mockHandleSignupPromotion).toHaveBeenCalledWith(USER, true, null);
  });

  it('returns 413 with no-store when the POST body exceeds the byte bound', async () => {
    const response = await POST(
      makeRequest({ telemetryId: 'telemetry-1', pad: 'x'.repeat(17 * 1024) })
    );

    expect(response.status).toBe(413);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'PAYLOAD_TOO_LARGE' });
    expect(mockGetStytchStatus).not.toHaveBeenCalled();
    expect(mockHandleSignupPromotion).not.toHaveBeenCalled();
  });
});
