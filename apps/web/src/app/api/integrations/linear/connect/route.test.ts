import { beforeEach, describe, expect, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { captureException } from '@sentry/nextjs';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { getLinearOAuthUrl } from '@/lib/integrations/linear-service';
import { verifyOAuthState } from '@/lib/integrations/oauth-state';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@/lib/integrations/linear-service', () => ({
  getLinearOAuthUrl: jest.fn(),
}));
jest.mock('@/lib/integrations/provider-oauth-attempts', () => ({
  beginProviderOAuthAttempt: jest.fn(async () => undefined),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(async () => undefined),
}));
jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  requireActiveSubscriptionOrTrial: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedGetLinearOAuthUrl = jest.mocked(getLinearOAuthUrl);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedAssertOrganizationSso = jest.mocked(assertOrganizationSso);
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
    mockedAssertOrganizationSso.mockResolvedValue(undefined);
    mockedRequireActiveSubscriptionOrTrial.mockResolvedValue({
      isReadOnly: false,
      daysRemaining: 30,
    });
  });

  test('redirects unauthenticated users to sign in with the connect URL as the callback', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: new Response(null, { status: 401 }),
    } as never);

    const response = await callLinearConnect(
      makeRequest('/api/integrations/linear/connect?organizationId=org-linear-123')
    );

    const location = response.headers.get('location');
    expect(location).toBeTruthy();
    const url = new URL(location ?? '');
    expect(url.pathname).toBe('/users/sign_in');
    expect(url.searchParams.get('callbackPath')).toBe(
      '/api/integrations/linear/connect?organizationId=org-linear-123'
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

  test('authorizes org-scoped installs for owners and billing managers with an active subscription', async () => {
    await callLinearConnect(
      makeRequest('/api/integrations/linear/connect?organizationId=org-linear-123')
    );

    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      'org-linear-123',
      ORGANIZATION_BILLING_ROLES
    );
    expect(mockedRequireActiveSubscriptionOrTrial).toHaveBeenCalledWith('org-linear-123');
    const state = mockedGetLinearOAuthUrl.mock.calls[0]?.[0];
    expect(await verifyOAuthState(state ?? null)).toEqual(
      expect.objectContaining({
        owner: 'org_org-linear-123',
        userId: USER_ID,
      })
    );
  });

  test('redirects org authorization failures without creating an OAuth URL', async () => {
    mockedEnsureMemberOrganizationAccess.mockRejectedValue(new Error('unauthorized'));

    const response = await callLinearConnect(
      makeRequest('/api/integrations/linear/connect?organizationId=org-linear-123')
    );

    const location = response.headers.get('location');
    expect(location).toBeTruthy();
    const url = new URL(location ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      '/organizations/org-linear-123/integrations/linear?error=oauth_init_failed'
    );
    expect(mockedRequireActiveSubscriptionOrTrial).not.toHaveBeenCalled();
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
  });

  test('redirects inactive org subscription failures without creating an OAuth URL', async () => {
    mockedRequireActiveSubscriptionOrTrial.mockRejectedValue(new Error('inactive subscription'));

    const response = await callLinearConnect(
      makeRequest('/api/integrations/linear/connect?organizationId=org-linear-123')
    );

    const location = response.headers.get('location');
    expect(location).toBeTruthy();
    const url = new URL(location ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      '/organizations/org-linear-123/integrations/linear?error=oauth_init_failed'
    );
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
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

  test('refuses an organization connect when its live SSO policy denies the caller', async () => {
    mockedAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const response = await callLinearConnect(
      makeRequest('/api/integrations/linear/connect?organizationId=org-linear-123')
    );

    const url = new URL(response.headers.get('location') ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      '/organizations/org-linear-123/integrations/linear?error=sso_required'
    );
    expect(mockedAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, 'org-linear-123');
    expect(mockedEnsureMemberOrganizationAccess.mock.invocationCallOrder[0]).toBeLessThan(
      mockedAssertOrganizationSso.mock.invocationCallOrder[0]!
    );
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  test('fails closed with oauth_init_failed when the SSO policy lookup is unavailable', async () => {
    mockedAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );

    const response = await callLinearConnect(
      makeRequest('/api/integrations/linear/connect?organizationId=org-linear-123')
    );

    const url = new URL(response.headers.get('location') ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      '/organizations/org-linear-123/integrations/linear?error=oauth_init_failed'
    );
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
    expect(mockedCaptureException).toHaveBeenCalled();
  });

  test('does not consult organization SSO policy for a personal connect', async () => {
    await callLinearConnect(makeRequest('/api/integrations/linear/connect'));

    expect(mockedAssertOrganizationSso).not.toHaveBeenCalled();
  });
});
