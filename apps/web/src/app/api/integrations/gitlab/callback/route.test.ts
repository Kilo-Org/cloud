import { beforeEach, describe, expect, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { captureException } from '@sentry/nextjs';
import { NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { createGitLabOAuthState } from '@/lib/integrations/platforms/gitlab/oauth-state';
import { exchangeGitLabOAuthCode } from '@/lib/integrations/platforms/gitlab/adapter';
import { getGitLabOAuthCredentials } from '@/lib/integrations/platforms/gitlab/oauth-credentials';

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@/lib/integrations/gitlab-service', () => ({
  instanceUrlChanged: jest.fn(),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(async () => undefined),
}));
jest.mock('@/lib/agent-config/db/agent-configs', () => ({
  resetCodeReviewConfigForOwner: jest.fn(),
}));
jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  exchangeGitLabOAuthCode: jest.fn(),
  fetchGitLabUser: jest.fn(),
  fetchGitLabProjects: jest.fn(),
  calculateTokenExpiry: jest.fn(),
}));
jest.mock('@/lib/integrations/platforms/gitlab/oauth-credentials', () => ({
  getGitLabOAuthCredentials: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockedExchangeGitLabOAuthCode = jest.mocked(exchangeGitLabOAuthCode);
const mockedGetGitLabOAuthCredentials = jest.mocked(getGitLabOAuthCredentials);
const mockedCaptureException = jest.mocked(captureException);

const USER_ID = '034489e8-19e0-4479-9d69-2edad719e847';
const OTHER_USER_ID = 'c00b91a1-6959-4b04-9ef8-e8d37b340f4a';
const ORGANIZATION_ID = '7e3011af-e99d-444f-8171-54c2225b87dc';

function makeRequest(pathWithQuery: string) {
  return new NextRequest(`http://localhost:3000${pathWithQuery}`);
}

function expectRedirectLocation(response: Response, expectedPathWithQuery: string) {
  const location = response.headers.get('location');
  expect(location).toBeTruthy();
  const url = new URL(location ?? '');
  expect(`${url.pathname}${url.search}`).toBe(expectedPathWithQuery);
}

async function callGitLabCallback(request: NextRequest) {
  const { GET } = await import('../../[platform]/callback/route');
  return GET(request, { params: Promise.resolve({ platform: 'gitlab' }) });
}

describe('GET /api/integrations/gitlab/callback', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
    } as never);
    mockedEnsureMemberOrganizationAccess.mockResolvedValue('owner');
    mockedAssertOrganizationSso.mockResolvedValue(undefined);
    mockedGetGitLabOAuthCredentials.mockResolvedValue(null);
  });

  test('rejects attacker-controlled raw state before exchanging an OAuth code', async () => {
    const forgedState = `user_${USER_ID}|https://attacker.example`;
    const response = await callGitLabCallback(
      makeRequest(
        `/api/integrations/gitlab/callback?code=anything&state=${encodeURIComponent(forgedState)}`
      )
    );

    expectRedirectLocation(response, '/integrations?error=invalid_state');
    expect(mockedExchangeGitLabOAuthCode).not.toHaveBeenCalled();
  });

  test('rejects a signed state created for a different user', async () => {
    const state = await createGitLabOAuthState(
      {
        owner: { type: 'user', id: OTHER_USER_ID },
      },
      OTHER_USER_ID
    );
    const response = await callGitLabCallback(
      makeRequest(
        `/api/integrations/gitlab/callback?code=anything&state=${encodeURIComponent(state)}`
      )
    );

    expectRedirectLocation(response, '/integrations?error=unauthorized');
    expect(mockedExchangeGitLabOAuthCode).not.toHaveBeenCalled();
  });

  test('uses verified GitLab state for missing-code redirects', async () => {
    const state = await createGitLabOAuthState(
      {
        owner: { type: 'user', id: USER_ID },
        instanceUrl: 'https://gitlab.example.com',
        customCredentialsRef: 'cached-credentials-ref',
      },
      USER_ID
    );
    const response = await callGitLabCallback(
      makeRequest(`/api/integrations/gitlab/callback?state=${encodeURIComponent(state)}`)
    );

    expectRedirectLocation(response, '/integrations/gitlab?error=missing_code');
    expect(mockedGetGitLabOAuthCredentials).not.toHaveBeenCalled();
    expect(mockedExchangeGitLabOAuthCode).not.toHaveBeenCalled();
  });

  test('redirects oauth errors to returnTo when signed state carries one', async () => {
    const state = await createGitLabOAuthState(
      {
        owner: { type: 'user', id: USER_ID },
        returnTo: '/claw/new?step=gitlab',
      },
      USER_ID
    );
    const response = await callGitLabCallback(
      makeRequest(
        `/api/integrations/gitlab/callback?error=access_denied&state=${encodeURIComponent(state)}`
      )
    );

    expectRedirectLocation(response, '/claw/new?step=gitlab&error=access_denied');
    expect(mockedExchangeGitLabOAuthCode).not.toHaveBeenCalled();
  });

  test('uses returnTo for missing-code redirects when signed state carries one', async () => {
    const state = await createGitLabOAuthState(
      {
        owner: { type: 'user', id: USER_ID },
        returnTo: '/claw/new?step=gitlab',
      },
      USER_ID
    );
    const response = await callGitLabCallback(
      makeRequest(`/api/integrations/gitlab/callback?state=${encodeURIComponent(state)}`)
    );

    expectRedirectLocation(response, '/claw/new?step=gitlab&error=missing_code');
    expect(mockedExchangeGitLabOAuthCode).not.toHaveBeenCalled();
  });

  test('rejects callback exchange when cached custom OAuth credentials have expired', async () => {
    const state = await createGitLabOAuthState(
      {
        owner: { type: 'user', id: USER_ID },
        instanceUrl: 'https://gitlab.example.com',
        customCredentialsRef: 'expired-credentials-ref',
      },
      USER_ID
    );
    const response = await callGitLabCallback(
      makeRequest(
        `/api/integrations/gitlab/callback?code=anything&state=${encodeURIComponent(state)}`
      )
    );

    expectRedirectLocation(response, '/integrations/gitlab?error=connection_failed');
    expect(mockedGetGitLabOAuthCredentials).toHaveBeenCalledWith('expired-credentials-ref');
    expect(mockedExchangeGitLabOAuthCode).not.toHaveBeenCalled();
  });

  test('rejects signed state with an http instance URL before exchanging an OAuth code', async () => {
    const state = await createGitLabOAuthState(
      {
        owner: { type: 'user', id: USER_ID },
        instanceUrl: 'http://gitlab.example.com',
        customCredentialsRef: 'cached-credentials-ref',
      },
      USER_ID
    );

    const response = await callGitLabCallback(
      makeRequest(
        `/api/integrations/gitlab/callback?code=anything&state=${encodeURIComponent(state)}`
      )
    );

    expectRedirectLocation(response, '/integrations?error=invalid_state');
    expect(mockedGetGitLabOAuthCredentials).not.toHaveBeenCalled();
    expect(mockedExchangeGitLabOAuthCode).not.toHaveBeenCalled();
  });

  test('loads cached custom OAuth credentials before the code exchange', async () => {
    mockedGetGitLabOAuthCredentials.mockResolvedValue({
      clientId: 'self-hosted-client',
      clientSecret: 'self-hosted-secret',
    });
    mockedExchangeGitLabOAuthCode.mockRejectedValueOnce(new Error('stop after exchange'));

    const state = await createGitLabOAuthState(
      {
        owner: { type: 'user', id: USER_ID },
        instanceUrl: 'https://gitlab.example.com',
        customCredentialsRef: 'cached-credentials-ref',
      },
      USER_ID
    );
    await callGitLabCallback(
      makeRequest(
        `/api/integrations/gitlab/callback?code=anything&state=${encodeURIComponent(state)}`
      )
    );

    expect(mockedExchangeGitLabOAuthCode).toHaveBeenCalledWith(
      'anything',
      'https://gitlab.example.com',
      {
        clientId: 'self-hosted-client',
        clientSecret: 'self-hosted-secret',
      }
    );
  });

  test('refuses an organization callback when the live SSO policy denies the caller', async () => {
    mockedAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );
    const state = await createGitLabOAuthState(
      { owner: { type: 'org', id: ORGANIZATION_ID } },
      USER_ID
    );

    const response = await callGitLabCallback(
      makeRequest(
        `/api/integrations/gitlab/callback?code=anything&state=${encodeURIComponent(state)}`
      )
    );

    expectRedirectLocation(
      response,
      `/organizations/${ORGANIZATION_ID}/integrations/gitlab?error=sso_required`
    );
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      ORGANIZATION_ID,
      expect.anything()
    );
    expect(mockedAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, ORGANIZATION_ID);
    expect(mockedEnsureMemberOrganizationAccess.mock.invocationCallOrder[0]).toBeLessThan(
      mockedAssertOrganizationSso.mock.invocationCallOrder[0]!
    );
    expect(mockedExchangeGitLabOAuthCode).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  test('fails closed when the organization SSO policy lookup is unavailable', async () => {
    mockedAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );
    const state = await createGitLabOAuthState(
      { owner: { type: 'org', id: ORGANIZATION_ID } },
      USER_ID
    );

    const response = await callGitLabCallback(
      makeRequest(
        `/api/integrations/gitlab/callback?code=anything&state=${encodeURIComponent(state)}`
      )
    );

    expectRedirectLocation(
      response,
      `/organizations/${ORGANIZATION_ID}/integrations/gitlab?error=connection_failed`
    );
    expect(mockedExchangeGitLabOAuthCode).not.toHaveBeenCalled();
    expect(mockedCaptureException).toHaveBeenCalled();
  });

  test('checks membership before organization SSO policy', async () => {
    mockedEnsureMemberOrganizationAccess.mockRejectedValueOnce(
      new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have the required organizational role to access this feature',
      })
    );
    const state = await createGitLabOAuthState(
      { owner: { type: 'org', id: ORGANIZATION_ID } },
      USER_ID
    );

    const response = await callGitLabCallback(
      makeRequest(
        `/api/integrations/gitlab/callback?code=anything&state=${encodeURIComponent(state)}`
      )
    );

    expectRedirectLocation(
      response,
      `/organizations/${ORGANIZATION_ID}/integrations/gitlab?error=permission_required`
    );
    expect(mockedAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockedExchangeGitLabOAuthCode).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });
});
