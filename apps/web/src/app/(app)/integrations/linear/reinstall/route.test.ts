import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { getLinearOAuthUrl } from '@/lib/integrations/linear-service';
import { verifyOAuthState } from '@/lib/integrations/oauth-state';
import { beginProviderOAuthAttempt } from '@/lib/integrations/provider-oauth-attempts';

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
const mockedBeginProviderOAuthAttempt = jest.mocked(beginProviderOAuthAttempt);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000123';
const AUTHORIZE_URL = 'https://linear.app/oauth/authorize?state=signed';

function makeRequest(pathWithQuery = '/integrations/linear/reinstall') {
  return new NextRequest(`https://example.test${pathWithQuery}`);
}

async function callReinstall(request: NextRequest) {
  const { GET } = await import('./route');
  return GET(request);
}

describe('GET /integrations/linear/reinstall', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
    } as never);
    mockedGetLinearOAuthUrl.mockReturnValue(AUTHORIZE_URL);
    mockedEnsureMemberOrganizationAccess.mockResolvedValue('owner');
    mockedRequireActiveSubscriptionOrTrial.mockResolvedValue({
      isReadOnly: false,
      daysRemaining: 30,
    });
  });

  test('redirects unauthenticated users to sign in with the reinstall URL as the callback', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: new Response(null, { status: 401 }),
    } as never);

    const response = await callReinstall(makeRequest());

    const url = new URL(response.headers.get('location') ?? '');
    expect(url.pathname).toBe('/users/sign_in');
    expect(url.searchParams.get('callbackPath')).toBe('/integrations/linear/reinstall');
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
    expect(mockedBeginProviderOAuthAttempt).not.toHaveBeenCalled();
  });

  test('redirects authenticated users directly to the Linear authorize URL', async () => {
    const response = await callReinstall(makeRequest());

    const url = response.headers.get('location');
    expect(url).toBe(AUTHORIZE_URL);
    expect(new URL(url ?? '').pathname).not.toBe('/api/integrations/linear/connect');
    const state = mockedGetLinearOAuthUrl.mock.calls[0]?.[0];
    expect(await verifyOAuthState(state ?? null)).toEqual(
      expect.objectContaining({
        owner: `user_${USER_ID}`,
        userId: USER_ID,
        provider: 'linear',
        purpose: 'provider_install',
      })
    );
    expect(mockedBeginProviderOAuthAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: USER_ID,
        owner: { type: 'user', id: USER_ID },
        provider: 'linear',
        purpose: 'provider_install',
      })
    );
  });

  test('applies shared organization checks when an organizationId is supplied', async () => {
    const response = await callReinstall(
      makeRequest(`/integrations/linear/reinstall?organizationId=${ORGANIZATION_ID}`)
    );

    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      ORGANIZATION_ID,
      ORGANIZATION_MANAGE_ROLES
    );
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      expect.objectContaining({ browserSso: {} }),
      ORGANIZATION_ID
    );
    expect(mockedRequireActiveSubscriptionOrTrial).toHaveBeenCalledWith(ORGANIZATION_ID);
    expect(response.headers.get('location')).toBe(AUTHORIZE_URL);
  });

  test('refuses an organization install when the shared membership check fails', async () => {
    mockedEnsureMemberOrganizationAccess.mockRejectedValue(new Error('unauthorized'));

    const response = await callReinstall(
      makeRequest(`/integrations/linear/reinstall?organizationId=${ORGANIZATION_ID}`)
    );

    const url = new URL(response.headers.get('location') ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      `/organizations/${ORGANIZATION_ID}/integrations/linear?error=oauth_init_failed`
    );
    expect(mockedRequireActiveSubscriptionOrTrial).toHaveBeenCalledWith(ORGANIZATION_ID);
    expect(mockedGetLinearOAuthUrl).not.toHaveBeenCalled();
  });
});
