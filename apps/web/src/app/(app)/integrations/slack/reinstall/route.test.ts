import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { getSlackOAuthUrl } from '@/lib/integrations/slack-service';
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
jest.mock('@/lib/integrations/slack-service', () => ({
  getSlackOAuthUrl: jest.fn(),
}));
jest.mock('@/lib/integrations/provider-oauth-attempts', () => ({
  beginProviderOAuthAttempt: jest.fn(async () => undefined),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/routers/organizations/utils'),
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedGetSlackOAuthUrl = jest.mocked(getSlackOAuthUrl);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedBeginProviderOAuthAttempt = jest.mocked(beginProviderOAuthAttempt);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000123';
const AUTHORIZE_URL = 'https://slack.com/oauth/v2/authorize?state=signed';

function makeRequest(pathWithQuery = '/integrations/slack/reinstall') {
  return new NextRequest(`https://example.test${pathWithQuery}`);
}

async function callReinstall(request: NextRequest) {
  const { GET } = await import('./route');
  return GET(request);
}

describe('GET /integrations/slack/reinstall', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
    } as never);
    mockedGetSlackOAuthUrl.mockReturnValue(AUTHORIZE_URL);
    mockedEnsureMemberOrganizationAccess.mockResolvedValue('owner');
  });

  test('redirects unauthenticated users to sign in preserving the reinstall query string', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: new Response(null, { status: 401 }),
    } as never);

    const query = `returnTo=${encodeURIComponent('/settings')}&organizationId=${ORGANIZATION_ID}`;
    const response = await callReinstall(makeRequest(`/integrations/slack/reinstall?${query}`));

    const url = new URL(response.headers.get('location') ?? '');
    expect(url.pathname).toBe('/users/sign_in');
    expect(url.searchParams.get('callbackPath')).toBe(`/integrations/slack/reinstall?${query}`);
    expect(mockedGetSlackOAuthUrl).not.toHaveBeenCalled();
    expect(mockedBeginProviderOAuthAttempt).not.toHaveBeenCalled();
  });

  test('redirects authenticated users directly to the Slack authorize URL', async () => {
    const response = await callReinstall(makeRequest());

    expect(response.headers.get('location')).toBe(AUTHORIZE_URL);
    expect(mockedBeginProviderOAuthAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: USER_ID,
        owner: { type: 'user', id: USER_ID },
        provider: 'slack',
        purpose: 'provider_install',
      })
    );
  });

  test('applies shared organization checks when an organizationId is supplied', async () => {
    const response = await callReinstall(
      makeRequest(`/integrations/slack/reinstall?organizationId=${ORGANIZATION_ID}`)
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
    expect(response.headers.get('location')).toBe(AUTHORIZE_URL);
  });

  test('refuses an organization install when the shared membership check fails', async () => {
    mockedEnsureMemberOrganizationAccess.mockRejectedValue(new Error('unauthorized'));

    const response = await callReinstall(
      makeRequest(`/integrations/slack/reinstall?organizationId=${ORGANIZATION_ID}`)
    );

    const url = new URL(response.headers.get('location') ?? '');
    expect(`${url.pathname}${url.search}`).toBe(
      `/organizations/${ORGANIZATION_ID}/integrations/slack?error=oauth_init_failed`
    );
    expect(mockedGetSlackOAuthUrl).not.toHaveBeenCalled();
  });
});
