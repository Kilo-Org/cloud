import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { buildGitLabOAuthUrl } from '@/lib/integrations/platforms/gitlab/adapter';
import { createGitLabOAuthState } from '@/lib/integrations/platforms/gitlab/oauth-state';
import { storeGitLabOAuthCredentials } from '@/lib/integrations/platforms/gitlab/oauth-credentials';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { captureException } from '@sentry/nextjs';
import { TRPCError } from '@trpc/server';

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/routers/organizations/utils'),
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  buildGitLabOAuthUrl: jest.fn(),
}));
jest.mock('@/lib/integrations/platforms/gitlab/oauth-state', () => ({
  DEFAULT_GITLAB_OAUTH_INSTANCE_URL: 'https://gitlab.com',
  createGitLabOAuthState: jest.fn(),
}));
jest.mock('@/lib/integrations/platforms/gitlab/oauth-credentials', () => ({
  storeGitLabOAuthCredentials: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedBuildGitLabOAuthUrl = jest.mocked(buildGitLabOAuthUrl);
const mockedCreateGitLabOAuthState = jest.mocked(createGitLabOAuthState);
const mockedStoreGitLabOAuthCredentials = jest.mocked(storeGitLabOAuthCredentials);
const mockedAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedCaptureException = jest.mocked(captureException);

const USER_ID = '034489e8-19e0-4479-9d69-2edad719e847';

function makeRequest(pathWithQuery: string) {
  return new NextRequest(`http://localhost:3000${pathWithQuery}`);
}

function makeJsonRequest(pathWithQuery: string, body: unknown) {
  return new NextRequest(`http://localhost:3000${pathWithQuery}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function expectRedirectLocation(response: Response, expectedPathWithQuery: string) {
  const location = response.headers.get('location');
  expect(location).toBeTruthy();
  const url = new URL(location ?? '');
  expect(`${url.pathname}${url.search}`).toBe(expectedPathWithQuery);
}

async function callGitLabConnect(request: NextRequest) {
  const { GET } = await import('../../[platform]/connect/route');
  return GET(request, { params: Promise.resolve({ platform: 'gitlab' }) });
}

async function callGitLabConnectPost(request: NextRequest) {
  const { POST } = await import('../../[platform]/connect/route');
  return POST(request, { params: Promise.resolve({ platform: 'gitlab' }) });
}

describe('GET /api/integrations/gitlab/connect', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
    } as never);
    mockedCreateGitLabOAuthState.mockResolvedValue('signed-gitlab-state');
    mockedStoreGitLabOAuthCredentials.mockResolvedValue('cached-credentials-ref');
    mockedBuildGitLabOAuthUrl.mockReturnValue('https://gitlab.com/oauth/authorize?state=signed');
  });

  test('creates signed personal OAuth state before redirecting to GitLab', async () => {
    const response = await callGitLabConnect(makeRequest('/api/integrations/gitlab/connect'));

    expect(response.headers.get('location')).toBe(
      'https://gitlab.com/oauth/authorize?state=signed'
    );
    expect(mockedCreateGitLabOAuthState).toHaveBeenCalledWith(
      {
        owner: { type: 'user', id: USER_ID },
      },
      USER_ID
    );
    expect(mockedBuildGitLabOAuthUrl).toHaveBeenCalledWith(
      'signed-gitlab-state',
      undefined,
      undefined
    );
  });

  test('redirects unauthenticated first-party users to sign in with the connect URL as the callback', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: new Response(null, { status: 401 }),
    } as never);

    const response = await callGitLabConnect(
      makeRequest('/api/integrations/gitlab/connect?organizationId=org-gitlab-123')
    );

    const location = response.headers.get('location');
    expect(location).toBeTruthy();
    const url = new URL(location ?? '');
    expect(url.pathname).toBe('/users/sign_in');
    expect(url.searchParams.get('callbackPath')).toBe(
      '/api/integrations/gitlab/connect?organizationId=org-gitlab-123'
    );
    expect(mockedCreateGitLabOAuthState).not.toHaveBeenCalled();
    expect(mockedStoreGitLabOAuthCredentials).not.toHaveBeenCalled();
    expect(mockedBuildGitLabOAuthUrl).not.toHaveBeenCalled();
  });

  test('does not preserve self-hosted client secrets through sign-in callback URLs', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: new Response(null, { status: 401 }),
    } as never);

    const response = await callGitLabConnect(
      makeRequest(
        '/api/integrations/gitlab/connect?organizationId=org-gitlab-123&instanceUrl=https%3A%2F%2Fgitlab.example.com&clientId=client-id&clientSecret=client-secret'
      )
    );

    const location = response.headers.get('location');
    expect(location).toBeTruthy();
    const url = new URL(location ?? '');
    expect(url.pathname).toBe('/users/sign_in');
    expect(url.searchParams.get('callbackPath')).toBe(
      '/organizations/org-gitlab-123/integrations/gitlab'
    );
    expect(location).not.toContain('clientSecret');
    expect(location).not.toContain('client-secret');
    expect(mockedCreateGitLabOAuthState).not.toHaveBeenCalled();
    expect(mockedStoreGitLabOAuthCredentials).not.toHaveBeenCalled();
    expect(mockedBuildGitLabOAuthUrl).not.toHaveBeenCalled();
  });

  test('does not initialize a self-hosted flow without custom OAuth credentials', async () => {
    const response = await callGitLabConnect(
      makeRequest('/api/integrations/gitlab/connect?instanceUrl=https%3A%2F%2Fattacker.example')
    );

    expectRedirectLocation(response, '/integrations/gitlab?error=oauth_init_failed');
    expect(mockedCreateGitLabOAuthState).not.toHaveBeenCalled();
    expect(mockedBuildGitLabOAuthUrl).not.toHaveBeenCalled();
  });

  test('stores self-hosted credentials and binds only their Redis reference into signed state', async () => {
    const response = await callGitLabConnectPost(
      makeJsonRequest('/api/integrations/gitlab/connect', {
        instanceUrl: 'https://GitLab.Example.com/gitlab/',
        clientId: 'client-id',
        clientSecret: 'client-secret',
      })
    );
    const responseBody = (await response.json()) as { url?: string };

    expect(mockedStoreGitLabOAuthCredentials).toHaveBeenCalledWith({
      clientId: 'client-id',
      clientSecret: 'client-secret',
    });
    expect(mockedCreateGitLabOAuthState).toHaveBeenCalledWith(
      {
        owner: { type: 'user', id: USER_ID },
        instanceUrl: 'https://gitlab.example.com/gitlab',
        customCredentialsRef: 'cached-credentials-ref',
      },
      USER_ID
    );
    expect(mockedBuildGitLabOAuthUrl).toHaveBeenCalledWith(
      'signed-gitlab-state',
      'https://gitlab.example.com/gitlab',
      {
        clientId: 'client-id',
        clientSecret: 'client-secret',
      }
    );
    expect(responseBody.url).toBe('https://gitlab.com/oauth/authorize?state=signed');
  });

  test('does not initialize self-hosted OAuth for http instance URLs', async () => {
    const response = await callGitLabConnectPost(
      makeJsonRequest('/api/integrations/gitlab/connect', {
        instanceUrl: 'http://gitlab.example.com',
        clientId: 'client-id',
        clientSecret: 'client-secret',
      })
    );
    const responseBody = (await response.json()) as { error?: string };

    expect(response.status).toBe(500);
    expect(responseBody.error).toBe('oauth_init_failed');
    expect(mockedStoreGitLabOAuthCredentials).not.toHaveBeenCalled();
    expect(mockedCreateGitLabOAuthState).not.toHaveBeenCalled();
    expect(mockedBuildGitLabOAuthUrl).not.toHaveBeenCalled();
  });

  test('does not accept self-hosted credentials through authenticated GET query parameters', async () => {
    const response = await callGitLabConnect(
      makeRequest(
        '/api/integrations/gitlab/connect?instanceUrl=https%3A%2F%2Fgitlab.example.com&clientId=client-id&clientSecret=client-secret'
      )
    );

    expectRedirectLocation(response, '/integrations/gitlab?error=oauth_init_failed');
    expect(mockedStoreGitLabOAuthCredentials).not.toHaveBeenCalled();
    expect(mockedCreateGitLabOAuthState).not.toHaveBeenCalled();
    expect(mockedBuildGitLabOAuthUrl).not.toHaveBeenCalled();
  });

  test('preserves a valid returnTo in signed OAuth state', async () => {
    await callGitLabConnect(
      makeRequest('/api/integrations/gitlab/connect?returnTo=%2Fclaw%2Fnew%3Fstep%3Dgitlab')
    );

    expect(mockedCreateGitLabOAuthState).toHaveBeenCalledWith(
      {
        owner: { type: 'user', id: USER_ID },
        returnTo: '/claw/new?step=gitlab',
      },
      USER_ID
    );
  });

  test('drops invalid returnTo values from signed OAuth state', async () => {
    await callGitLabConnect(
      makeRequest('/api/integrations/gitlab/connect?returnTo=https%3A%2F%2Fevil.example.com%2Fpath')
    );

    expect(mockedCreateGitLabOAuthState).toHaveBeenCalledWith(
      {
        owner: { type: 'user', id: USER_ID },
      },
      USER_ID
    );
  });

  test('does not create OAuth state when credential caching is unavailable', async () => {
    mockedStoreGitLabOAuthCredentials.mockResolvedValue(null);

    const response = await callGitLabConnectPost(
      makeJsonRequest('/api/integrations/gitlab/connect', {
        instanceUrl: 'https://gitlab.example.com',
        clientId: 'client-id',
        clientSecret: 'client-secret',
      })
    );

    expect(response.status).toBe(500);
    expect(mockedCreateGitLabOAuthState).not.toHaveBeenCalled();
    expect(mockedBuildGitLabOAuthUrl).not.toHaveBeenCalled();
  });

  test('answers an unauthenticated POST with 401 before reading the body', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: new Response(null, { status: 401 }),
    } as never);

    const request = new NextRequest('http://localhost:3000/api/integrations/gitlab/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"instanceUrl":',
    });
    const readBody = jest.spyOn(request, 'json');

    const response = await callGitLabConnectPost(request);

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(readBody).not.toHaveBeenCalled();
    expect(mockedStoreGitLabOAuthCredentials).not.toHaveBeenCalled();
    expect(mockedCreateGitLabOAuthState).not.toHaveBeenCalled();
    expect(mockedBuildGitLabOAuthUrl).not.toHaveBeenCalled();
  });

  test('rejects an over-length field before starting the OAuth flow', async () => {
    const response = await callGitLabConnectPost(
      makeJsonRequest('/api/integrations/gitlab/connect', {
        instanceUrl: 'https://gitlab.example.com',
        clientId: 'client-id',
        clientSecret: 's'.repeat(513),
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid GitLab OAuth request' });
    expect(mockedStoreGitLabOAuthCredentials).not.toHaveBeenCalled();
    expect(mockedCreateGitLabOAuthState).not.toHaveBeenCalled();
    expect(mockedBuildGitLabOAuthUrl).not.toHaveBeenCalled();

    const overLongOrganizationId = await callGitLabConnectPost(
      makeJsonRequest('/api/integrations/gitlab/connect', {
        organizationId: 'o'.repeat(129),
      })
    );

    expect(overLongOrganizationId.status).toBe(400);
    expect(mockedCreateGitLabOAuthState).not.toHaveBeenCalled();
  });

  test('accepts field values that reach the configured bounds', async () => {
    const instanceOrigin = 'https://gitlab.example.com/';
    const instanceUrl = `${instanceOrigin}${'a'.repeat(2048 - instanceOrigin.length)}`;
    const returnTo = `/${'b'.repeat(2047)}`;

    const response = await callGitLabConnectPost(
      makeJsonRequest('/api/integrations/gitlab/connect', {
        instanceUrl,
        clientId: 'c'.repeat(512),
        clientSecret: 's'.repeat(512),
        returnTo,
      })
    );

    expect(instanceUrl).toHaveLength(2048);
    expect(returnTo).toHaveLength(2048);
    expect(response.status).toBe(200);
    expect(mockedStoreGitLabOAuthCredentials).toHaveBeenCalledWith({
      clientId: 'c'.repeat(512),
      clientSecret: 's'.repeat(512),
    });
    expect(mockedCreateGitLabOAuthState).toHaveBeenCalledWith(
      expect.objectContaining({ instanceUrl: instanceUrl.replace(/\/$/, ''), returnTo }),
      USER_ID
    );
  });

  test('enforces organization SSO after the role check on GET and redirects sso_required', async () => {
    const order: string[] = [];
    mockedEnsureMemberOrganizationAccess.mockImplementationOnce(async () => {
      order.push('role');
      return 'owner';
    });
    mockedAssertOrganizationSso.mockImplementationOnce(async () => {
      order.push('sso');
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'This organization requires SSO sign-in',
      });
    });

    const response = await callGitLabConnect(
      makeRequest('/api/integrations/gitlab/connect?organizationId=ORG-GITLAB-123')
    );

    expect(order).toEqual(['role', 'sso']);
    expect(mockedAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, 'org-gitlab-123');
    expectRedirectLocation(
      response,
      '/organizations/ORG-GITLAB-123/integrations/gitlab?error=sso_required'
    );
    expect(mockedStoreGitLabOAuthCredentials).not.toHaveBeenCalled();
    expect(mockedCreateGitLabOAuthState).not.toHaveBeenCalled();
    expect(mockedBuildGitLabOAuthUrl).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  test('enforces organization SSO before caching credentials on POST and returns 403 sso_required', async () => {
    const order: string[] = [];
    mockedEnsureMemberOrganizationAccess.mockImplementationOnce(async () => {
      order.push('role');
      return 'owner';
    });
    mockedAssertOrganizationSso.mockImplementationOnce(async () => {
      order.push('sso');
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'This organization requires SSO sign-in',
      });
    });

    const response = await callGitLabConnectPost(
      makeJsonRequest('/api/integrations/gitlab/connect', {
        organizationId: 'ORG-GITLAB-123',
        instanceUrl: 'https://gitlab.example.com',
        clientId: 'client-id',
        clientSecret: 'client-secret',
      })
    );

    expect(order).toEqual(['role', 'sso']);
    expect(mockedAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, 'org-gitlab-123');
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'sso_required' });
    expect(mockedStoreGitLabOAuthCredentials).not.toHaveBeenCalled();
    expect(mockedCreateGitLabOAuthState).not.toHaveBeenCalled();
    expect(mockedBuildGitLabOAuthUrl).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  test('fails closed on GET when the organization SSO policy lookup is unavailable', async () => {
    mockedAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );

    const response = await callGitLabConnect(
      makeRequest('/api/integrations/gitlab/connect?organizationId=org-gitlab-123')
    );

    expectRedirectLocation(
      response,
      '/organizations/org-gitlab-123/integrations/gitlab?error=oauth_init_failed'
    );
    expect(mockedCreateGitLabOAuthState).not.toHaveBeenCalled();
    expect(mockedCaptureException).toHaveBeenCalled();
  });

  test('fails closed on POST when the organization SSO policy lookup is unavailable', async () => {
    mockedAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );

    const response = await callGitLabConnectPost(
      makeJsonRequest('/api/integrations/gitlab/connect', {
        organizationId: 'org-gitlab-123',
      })
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'oauth_init_failed' });
    expect(mockedCreateGitLabOAuthState).not.toHaveBeenCalled();
    expect(mockedCaptureException).toHaveBeenCalled();
  });

  test('refuses an organization-scoped bearer token targeting personal scope on GET', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: 'org-gitlab-123',
    } as never);

    const response = await callGitLabConnect(makeRequest('/api/integrations/gitlab/connect'));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedCreateGitLabOAuthState).not.toHaveBeenCalled();
    expect(mockedBuildGitLabOAuthUrl).not.toHaveBeenCalled();
  });

  test('refuses a personal-scope-only bearer token targeting an organization on POST before caching credentials', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      utsPersonalScopeOnly: true,
    } as never);

    const response = await callGitLabConnectPost(
      makeJsonRequest('/api/integrations/gitlab/connect', {
        organizationId: 'org-gitlab-123',
        instanceUrl: 'https://gitlab.example.com',
        clientId: 'client-id',
        clientSecret: 'client-secret',
      })
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedStoreGitLabOAuthCredentials).not.toHaveBeenCalled();
    expect(mockedCreateGitLabOAuthState).not.toHaveBeenCalled();
    expect(mockedBuildGitLabOAuthUrl).not.toHaveBeenCalled();
  });

  test('admits an organization-scoped bearer token matching the POST organization case-insensitively', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: 'org-gitlab-123',
    } as never);

    const response = await callGitLabConnectPost(
      makeJsonRequest('/api/integrations/gitlab/connect', {
        organizationId: 'ORG-GITLAB-123',
      })
    );

    expect(response.status).toBe(200);
    expect(mockedCreateGitLabOAuthState).toHaveBeenCalled();
    expect(mockedBuildGitLabOAuthUrl).toHaveBeenCalled();
  });
});
