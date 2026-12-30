import { beforeEach, describe, expect, test } from '@jest/globals';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { captureException } from '@sentry/nextjs';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { getLinearOAuthUrl } from '@/lib/integrations/linear-service';
import { verifyOAuthState } from '@/lib/integrations/oauth-state';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';

const mockAssertOrganizationSso = jest.fn(
  async (_context: unknown, _organizationId: unknown) => undefined
);
jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/organizations/organization-sso-policy'),
  assertOrganizationSso: (context: unknown, organizationId: unknown) =>
    mockAssertOrganizationSso(context, organizationId),
}));
jest.mock('@/lib/integrations/linear-service', () => ({
  getLinearOAuthUrl: jest.fn(),
}));
jest.mock('@/lib/integrations/provider-oauth-attempts', () => ({
  beginProviderOAuthAttempt: jest.fn(async () => undefined),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/routers/organizations/utils'),
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  requireActiveSubscriptionOrTrial: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedGetLinearOAuthUrl = jest.mocked(getLinearOAuthUrl);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedRequireActiveSubscriptionOrTrial = jest.mocked(requireActiveSubscriptionOrTrial);
const mockedCaptureException = jest.mocked(captureException);
const USER_ID = '034489e8-19e0-4479-9d69-2edad719e847';

function makeRequest(pathWithQuery: string) {
  return new NextRequest(`http://localhost:3000${pathWithQuery}`);
}

async function callLinearConnect(request: NextRequest) {
  const { GET } = await import('../../[platform]/connect/route');
  return GET(request, { params: Promise.resolve({ platform: 'linear' }) });
}

describe('GET /api/integrations/linear/connect', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
    } as never);
    mockedGetLinearOAuthUrl.mockReturnValue('https://linear.app/oauth/authorize?state=signed');
    mockedEnsureMemberOrganizationAccess.mockResolvedValue('owner');
    mockedRequireActiveSubscriptionOrTrial.mockResolvedValue({
      isReadOnly: false,
      daysRemaining: 30,
    });
  });

  test.each([
    '..',
    '//evil.example',
    '../..//evil.example',
    'de96a4cb-f8ee-4597-9b27-c8acdf818b14/../../evil',
  ])('GET rejects malformed organization ID %s before authentication', async organizationId => {
    const response = await callLinearConnect(
      makeRequest(
        `/api/integrations/linear/connect?organizationId=${encodeURIComponent(organizationId)}`
      )
    );

    expect(response.status).toBe(400);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'Invalid organization ID' });
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
    expect(ensureMemberOrganizationAccess).not.toHaveBeenCalled();
  });

  test('redirects unauthenticated users to sign in with the connect URL as the callback', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: new Response(null, { status: 401 }),
    } as never);

    const response = await callLinearConnect(
      makeRequest(
        '/api/integrations/linear/connect?organizationId=de96a4cb-f8ee-4597-9b27-c8acdf818b14'
      )
    );

    const location = response.headers.get('location');
    expect(location).toBeTruthy();
    const url = new URL(location ?? '');
    expect(url.pathname).toBe('/users/sign_in');
    expect(url.searchParams.get('callbackPath')).toBe(
      '/api/integrations/linear/connect?organizationId=de96a4cb-f8ee-4597-9b27-c8acdf818b14'
    );
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
  });

  test('preserves a valid returnTo in signed OAuth state', async () => {
    await callLinearConnect(
      makeRequest('/api/integrations/linear/connect?returnTo=%2Fclaw%2Fnew%3Fstep%3Dlinear')
    );

    const state = mockedGetLinearOAuthUrl.mock.calls[0]?.[0];
    expect(await verifyOAuthState(state ?? null)).toEqual(
      expect.objectContaining({
        owner: `user_${USER_ID}`,
        userId: USER_ID,
        returnTo: '/claw/new?step=linear',
      })
    );
  });

  test('authorizes org-scoped installs for owners and admins with an active subscription', async () => {
    await callLinearConnect(
      makeRequest(
        '/api/integrations/linear/connect?organizationId=de96a4cb-f8ee-4597-9b27-c8acdf818b14'
      )
    );

    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      'de96a4cb-f8ee-4597-9b27-c8acdf818b14',
      ORGANIZATION_MANAGE_ROLES
    );
    expect(mockedRequireActiveSubscriptionOrTrial).toHaveBeenCalledWith(
      'de96a4cb-f8ee-4597-9b27-c8acdf818b14'
    );
    const state = mockedGetLinearOAuthUrl.mock.calls[0]?.[0];
    expect(await verifyOAuthState(state ?? null)).toEqual(
      expect.objectContaining({
        owner: 'org_de96a4cb-f8ee-4597-9b27-c8acdf818b14',
        userId: USER_ID,
      })
    );
  });

  test('membership denial wins over concurrent SSO and subscription failures', async () => {
    mockedEnsureMemberOrganizationAccess.mockRejectedValue(
      new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have access to this organization',
      })
    );
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );
    mockedRequireActiveSubscriptionOrTrial.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Trial expired' })
    );

    const response = await callLinearConnect(
      makeRequest(
        '/api/integrations/linear/connect?organizationId=de96a4cb-f8ee-4597-9b27-c8acdf818b14'
      )
    );

    const location = response.headers.get('location');
    expect(location).toBeTruthy();
    const url = new URL(location ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      '/organizations/de96a4cb-f8ee-4597-9b27-c8acdf818b14/integrations/linear?error=organization_access_required'
    );
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      expect.objectContaining({ browserSso: {} }),
      'de96a4cb-f8ee-4597-9b27-c8acdf818b14'
    );
    expect(mockedCaptureException).not.toHaveBeenCalled();
    expect(mockedRequireActiveSubscriptionOrTrial).toHaveBeenCalledWith(
      'de96a4cb-f8ee-4597-9b27-c8acdf818b14'
    );
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
  });

  test('refuses an organization connect when the live SSO policy denies a non-SSO session', async () => {
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );
    mockedRequireActiveSubscriptionOrTrial.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Trial expired' })
    );

    const response = await callLinearConnect(
      makeRequest(
        '/api/integrations/linear/connect?organizationId=DE96A4CB-F8EE-4597-9B27-C8ACDF818B14'
      )
    );

    const location = response.headers.get('location');
    expect(location).toBeTruthy();
    const url = new URL(location ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      '/organizations/DE96A4CB-F8EE-4597-9B27-C8ACDF818B14/integrations/linear?error=sso_required'
    );
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      'DE96A4CB-F8EE-4597-9B27-C8ACDF818B14',
      ORGANIZATION_MANAGE_ROLES
    );
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      expect.objectContaining({ browserSso: {} }),
      'de96a4cb-f8ee-4597-9b27-c8acdf818b14'
    );
    expect(mockedEnsureMemberOrganizationAccess.mock.invocationCallOrder[0]!).toBeLessThan(
      mockAssertOrganizationSso.mock.invocationCallOrder[0]!
    );
    expect(mockedRequireActiveSubscriptionOrTrial).toHaveBeenCalledWith(
      'DE96A4CB-F8EE-4597-9B27-C8ACDF818B14'
    );
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  test('runs subscription checks concurrently and fails closed when the SSO policy lookup is unavailable', async () => {
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );

    const response = await callLinearConnect(
      makeRequest(
        '/api/integrations/linear/connect?organizationId=de96a4cb-f8ee-4597-9b27-c8acdf818b14'
      )
    );

    const location = response.headers.get('location');
    expect(location).toBeTruthy();
    const url = new URL(location ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      '/organizations/de96a4cb-f8ee-4597-9b27-c8acdf818b14/integrations/linear?error=oauth_init_failed'
    );
    expect(mockedRequireActiveSubscriptionOrTrial).toHaveBeenCalledWith(
      'de96a4cb-f8ee-4597-9b27-c8acdf818b14'
    );
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
    expect(mockedCaptureException).toHaveBeenCalled();
  });

  test('never consults organization SSO for a personal connect', async () => {
    await callLinearConnect(makeRequest('/api/integrations/linear/connect'));

    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
  });

  test('redirects inactive org subscription failures without creating an OAuth URL', async () => {
    mockedRequireActiveSubscriptionOrTrial.mockRejectedValue(new Error('inactive subscription'));

    const response = await callLinearConnect(
      makeRequest(
        '/api/integrations/linear/connect?organizationId=de96a4cb-f8ee-4597-9b27-c8acdf818b14'
      )
    );

    const location = response.headers.get('location');
    expect(location).toBeTruthy();
    const url = new URL(location ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      '/organizations/de96a4cb-f8ee-4597-9b27-c8acdf818b14/integrations/linear?error=oauth_init_failed'
    );
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
  });

  test('does not misclassify a non-SSO FORBIDDEN from the subscription check as sso_required', async () => {
    mockedRequireActiveSubscriptionOrTrial.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Trial expired' })
    );

    const response = await callLinearConnect(
      makeRequest(
        '/api/integrations/linear/connect?organizationId=de96a4cb-f8ee-4597-9b27-c8acdf818b14'
      )
    );

    const location = response.headers.get('location');
    expect(location).toBeTruthy();
    const url = new URL(location ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      '/organizations/de96a4cb-f8ee-4597-9b27-c8acdf818b14/integrations/linear?error=oauth_init_failed'
    );
    expect(mockAssertOrganizationSso).toHaveBeenCalled();
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
    expect(mockedCaptureException).toHaveBeenCalled();
  });

  test('drops invalid returnTo values from signed OAuth state', async () => {
    await callLinearConnect(
      makeRequest('/api/integrations/linear/connect?returnTo=https%3A%2F%2Fevil.example.com%2Fpath')
    );

    const state = mockedGetLinearOAuthUrl.mock.calls[0]?.[0];
    expect(await verifyOAuthState(state ?? null)).toEqual(
      expect.objectContaining({
        owner: `user_${USER_ID}`,
        userId: USER_ID,
      })
    );
    expect(await verifyOAuthState(state ?? null)).not.toHaveProperty('returnTo');
  });

  test('refuses a personal-scope-only bearer token targeting an organization before subscription checks', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      utsPersonalScopeOnly: true,
    } as never);

    const response = await callLinearConnect(
      makeRequest(
        '/api/integrations/linear/connect?organizationId=de96a4cb-f8ee-4597-9b27-c8acdf818b14'
      )
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockedRequireActiveSubscriptionOrTrial).not.toHaveBeenCalled();
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
  });
});
