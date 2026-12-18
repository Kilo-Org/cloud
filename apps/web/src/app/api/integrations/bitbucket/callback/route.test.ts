import { beforeEach, describe, expect, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { captureException } from '@sentry/nextjs';
import { NextRequest } from 'next/server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { createOAuthState } from '@/lib/integrations/oauth-state';
import {
  exchangeBitbucketOAuthCode,
  fetchBitbucketUser,
  fetchBitbucketWorkspaces,
  type BitbucketOAuthTokens,
} from '@/lib/integrations/platforms/bitbucket/adapter';
import {
  BitbucketIntegrationAuthorizationError,
  BitbucketIntegrationConnectionConflictError,
  storeBitbucketIntegration,
} from '@/lib/integrations/platforms/bitbucket/credentials';
import { scheduleBitbucketRepositoryCachePrime } from '@/lib/integrations/platforms/bitbucket/repository-cache';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(async () => undefined),
}));
jest.mock('@/lib/integrations/platforms/bitbucket/adapter', () => ({
  exchangeBitbucketOAuthCode: jest.fn(),
  fetchBitbucketUser: jest.fn(),
  fetchBitbucketWorkspaces: jest.fn(),
}));
jest.mock('@/lib/integrations/platforms/bitbucket/credentials', () => ({
  BitbucketIntegrationAuthorizationError: class BitbucketIntegrationAuthorizationError extends Error {},
  BitbucketIntegrationConnectionConflictError: class BitbucketIntegrationConnectionConflictError extends Error {},
  storeBitbucketIntegration: jest.fn(),
}));
jest.mock('@/lib/integrations/platforms/bitbucket/repository-cache', () => ({
  scheduleBitbucketRepositoryCachePrime: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

const mockedCaptureException = jest.mocked(captureException);
const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockedExchangeBitbucketOAuthCode = jest.mocked(exchangeBitbucketOAuthCode);
const mockedFetchBitbucketUser = jest.mocked(fetchBitbucketUser);
const mockedFetchBitbucketWorkspaces = jest.mocked(fetchBitbucketWorkspaces);
const mockedStoreBitbucketIntegration = jest.mocked(storeBitbucketIntegration);
const mockedScheduleBitbucketRepositoryCachePrime = jest.mocked(
  scheduleBitbucketRepositoryCachePrime
);

const USER_ID = '034489e8-19e0-4479-9d69-2edad719e847';
const ORGANIZATION_ID = '7e3011af-e99d-444f-8171-54c2225b87dc';
const WEB_SESSION_ID = '123e4567-e89b-12d3-a456-426614174031';
const user = defineTestUser({ id: USER_ID, web_session_pepper: 'pepper' });
const BITBUCKET_TOKENS = {
  accessToken: 'access-token',
  refreshToken: 'refresh-token',
  tokenType: 'bearer',
  expiresIn: 3600,
  scopes: ['account', 'email', 'pullrequest', 'repository', 'repository:write', 'webhook'],
} satisfies BitbucketOAuthTokens;
const BITBUCKET_USER = {
  uuid: '{bitbucket-user}',
  nickname: 'bucket-user',
  displayName: 'Bucket User',
};
const WORKSPACE = {
  uuid: '{workspace-one}',
  slug: 'workspace-one',
  name: 'Workspace One',
};

function makeRequest(state: string, headers?: HeadersInit) {
  return new NextRequest(
    `http://localhost:3000/api/integrations/bitbucket/callback?code=authorization-code&state=${encodeURIComponent(state)}`,
    headers === undefined ? undefined : { headers }
  );
}

function expectRedirectLocation(response: Response, expectedPathWithQuery: string) {
  const location = response.headers.get('location');
  expect(location).toBeTruthy();
  const url = new URL(location ?? '');
  expect(`${url.pathname}${url.search}`).toBe(expectedPathWithQuery);
}

async function callBitbucketCallbackImplementation(request: NextRequest) {
  const { handleBitbucketOAuthCallback } =
    await import('@/lib/integrations/oauth/platforms/bitbucket-callback');
  return handleBitbucketOAuthCallback(request);
}

async function callPublicBitbucketCallback(request: NextRequest) {
  const { GET } = await import('../../[platform]/callback/route');
  return GET(request, { params: Promise.resolve({ platform: 'bitbucket' }) });
}

describe('GET /api/integrations/bitbucket/callback', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });
    mockedEnsureMemberOrganizationAccess.mockResolvedValue('owner');
    mockedAssertOrganizationSso.mockResolvedValue(undefined);
    mockedExchangeBitbucketOAuthCode.mockResolvedValue(BITBUCKET_TOKENS);
    mockedFetchBitbucketUser.mockResolvedValue(BITBUCKET_USER);
  });

  test('dispatches the public callback through the Bitbucket OAuth implementation', async () => {
    mockedFetchBitbucketWorkspaces.mockResolvedValue([WORKSPACE]);
    mockedStoreBitbucketIntegration.mockResolvedValue({
      status: 'connected',
      integrationId: 'integration-id',
    });
    const state = await createOAuthState(`user_${USER_ID}`, USER_ID, undefined, {
      provider: 'bitbucket',
    });

    const response = await callPublicBitbucketCallback(makeRequest(state));

    expectRedirectLocation(response, '/integrations/bitbucket?success=connected');
    expect(mockedStoreBitbucketIntegration).toHaveBeenCalledWith(
      expect.objectContaining({ availableWorkspaces: [WORKSPACE] })
    );
    expect(mockedScheduleBitbucketRepositoryCachePrime).toHaveBeenCalledWith({
      owner: { type: 'user', id: USER_ID },
      kiloUserId: USER_ID,
      integrationId: 'integration-id',
    });
  });

  test('keeps the implementation directly testable for personal support', async () => {
    mockedFetchBitbucketWorkspaces.mockResolvedValue([WORKSPACE]);
    mockedStoreBitbucketIntegration.mockResolvedValue({
      status: 'connected',
      integrationId: 'integration-id',
    });
    const state = await createOAuthState(`user_${USER_ID}`, USER_ID, undefined, {
      provider: 'bitbucket',
    });

    const response = await callBitbucketCallbackImplementation(makeRequest(state));

    expectRedirectLocation(response, '/integrations/bitbucket?success=connected');
    expect(mockedStoreBitbucketIntegration).toHaveBeenCalledWith(
      expect.objectContaining({ availableWorkspaces: [WORKSPACE] })
    );
    expect(mockedScheduleBitbucketRepositoryCachePrime).toHaveBeenCalledWith({
      owner: { type: 'user', id: USER_ID },
      kiloUserId: USER_ID,
      integrationId: 'integration-id',
    });
  });

  test('captures the verified scoped UTS browser authority for the cache prime', async () => {
    const utsBrowserSession = {
      handle: 'A'.repeat(43),
      expiresAt: 4_102_444_800,
      generation: 'cddc4814-f1a4-4a46-8893-0206377c2d15',
      reservationLive: false,
      sso: null,
    };
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      scopedUtsBrowserSession: true,
      utsBrowserSession,
      webSessionId: WEB_SESSION_ID,
      webSessionPepper: 'pepper',
    });
    mockedFetchBitbucketWorkspaces.mockResolvedValue([WORKSPACE]);
    mockedStoreBitbucketIntegration.mockResolvedValue({
      status: 'connected',
      integrationId: 'integration-id',
    });
    const state = await createOAuthState(`org_${ORGANIZATION_ID}`, USER_ID, undefined, {
      provider: 'bitbucket',
    });

    const request = makeRequest(state, { cookie: 'kilo-web-authority-abc=secret' });
    await callBitbucketCallbackImplementation(request);

    expect(mockedScheduleBitbucketRepositoryCachePrime).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: { type: 'org', id: ORGANIZATION_ID },
        kiloUserId: USER_ID,
        integrationId: 'integration-id',
        mint: expect.objectContaining({
          userId: USER_ID,
          scopedUtsBrowserSession: true,
          utsBrowserSession,
          webSessionId: WEB_SESSION_ID,
          webSessionPepper: 'pepper',
        }),
      })
    );
    const scheduled = mockedScheduleBitbucketRepositoryCachePrime.mock.calls[0]?.[0];
    expect(scheduled?.mint?.headersList?.get('cookie')).toBe('kilo-web-authority-abc=secret');
  });

  test.each([
    { session: 'a transition-cookie session', scoped: false },
    { session: 'a scoped session without mint context', scoped: true },
  ])('does not schedule a UTS prime from $session', async ({ scoped }) => {
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      browserSessionFamily: 'uts',
      scopedUtsBrowserSession: scoped ? true : undefined,
      webSessionId: WEB_SESSION_ID,
      webSessionPepper: 'pepper',
    });
    mockedFetchBitbucketWorkspaces.mockResolvedValue([WORKSPACE]);
    mockedStoreBitbucketIntegration.mockResolvedValue({
      status: 'connected',
      integrationId: 'integration-id',
    });
    const state = await createOAuthState(`user_${USER_ID}`, USER_ID, undefined, {
      provider: 'bitbucket',
    });

    await callBitbucketCallbackImplementation(makeRequest(state));

    expect(mockedScheduleBitbucketRepositoryCachePrime).toHaveBeenCalledWith({
      owner: { type: 'user', id: USER_ID },
      kiloUserId: USER_ID,
      integrationId: 'integration-id',
    });
  });

  test('redirects multiple workspaces to explicit selection', async () => {
    const secondWorkspace = {
      uuid: '{workspace-two}',
      slug: 'workspace-two',
      name: 'Workspace Two',
    };
    mockedFetchBitbucketWorkspaces.mockResolvedValue([WORKSPACE, secondWorkspace]);
    mockedStoreBitbucketIntegration.mockResolvedValue({
      status: 'workspace_selection_required',
      integrationId: 'integration-id',
    });
    const state = await createOAuthState(`user_${USER_ID}`, USER_ID, undefined, {
      provider: 'bitbucket',
    });

    const response = await callBitbucketCallbackImplementation(makeRequest(state));

    expectRedirectLocation(
      response,
      '/integrations/bitbucket?success=workspace_selection_required'
    );
  });

  test('does not replace an integration when no workspaces are available', async () => {
    mockedFetchBitbucketWorkspaces.mockResolvedValue([]);
    const state = await createOAuthState(`user_${USER_ID}`, USER_ID, undefined, {
      provider: 'bitbucket',
    });

    const response = await callBitbucketCallbackImplementation(makeRequest(state));

    expectRedirectLocation(response, '/integrations/bitbucket?error=no_workspaces');
    expect(mockedStoreBitbucketIntegration).not.toHaveBeenCalled();
  });

  test('reports authorization revoked during storage as unauthorized', async () => {
    mockedFetchBitbucketWorkspaces.mockResolvedValue([WORKSPACE]);
    mockedStoreBitbucketIntegration.mockRejectedValue(
      new BitbucketIntegrationAuthorizationError('authorization revoked')
    );
    const state = await createOAuthState(`org_${ORGANIZATION_ID}`, USER_ID, undefined, {
      provider: 'bitbucket',
    });

    const response = await callBitbucketCallbackImplementation(makeRequest(state));

    expectRedirectLocation(
      response,
      `/organizations/${ORGANIZATION_ID}/integrations/bitbucket?error=unauthorized`
    );
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  test('reports an existing Bitbucket connection without replacing it', async () => {
    mockedFetchBitbucketWorkspaces.mockResolvedValue([WORKSPACE]);
    mockedStoreBitbucketIntegration.mockRejectedValue(
      new BitbucketIntegrationConnectionConflictError()
    );
    const state = await createOAuthState(`org_${ORGANIZATION_ID}`, USER_ID, undefined, {
      provider: 'bitbucket',
    });

    const response = await callPublicBitbucketCallback(makeRequest(state));

    expectRedirectLocation(
      response,
      `/organizations/${ORGANIZATION_ID}/integrations/bitbucket?error=connection_exists`
    );
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  test('refuses an organization callback when the live SSO policy denies the caller', async () => {
    mockedAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );
    const state = await createOAuthState(`org_${ORGANIZATION_ID}`, USER_ID, undefined, {
      provider: 'bitbucket',
    });

    const response = await callBitbucketCallbackImplementation(makeRequest(state));

    expectRedirectLocation(
      response,
      `/organizations/${ORGANIZATION_ID}/integrations/bitbucket?error=sso_required`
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
    expect(mockedExchangeBitbucketOAuthCode).not.toHaveBeenCalled();
    expect(mockedStoreBitbucketIntegration).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  test('fails closed when the organization SSO policy lookup is unavailable', async () => {
    mockedAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );
    const state = await createOAuthState(`org_${ORGANIZATION_ID}`, USER_ID, undefined, {
      provider: 'bitbucket',
    });

    const response = await callBitbucketCallbackImplementation(makeRequest(state));

    expectRedirectLocation(
      response,
      `/organizations/${ORGANIZATION_ID}/integrations/bitbucket?error=connection_failed`
    );
    expect(mockedExchangeBitbucketOAuthCode).not.toHaveBeenCalled();
    expect(mockedStoreBitbucketIntegration).not.toHaveBeenCalled();
  });

  test('redirects a personal OAuth owner mismatch as unauthorized', async () => {
    const otherUserId = '0f6d2e44-7c31-4c9d-9c1b-9d07a5d8a9a1';
    const state = await createOAuthState(`user_${otherUserId}`, USER_ID, undefined, {
      provider: 'bitbucket',
    });

    const response = await callBitbucketCallbackImplementation(makeRequest(state));

    expectRedirectLocation(response, '/integrations/bitbucket?error=unauthorized');
    expect(mockedExchangeBitbucketOAuthCode).not.toHaveBeenCalled();
    expect(mockedStoreBitbucketIntegration).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  test('forwards verified browser SSO provenance to the policy check', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user,
      authFailedResponse: null,
      ssoSourceOrganizationId: 'org-source',
    });
    mockedFetchBitbucketWorkspaces.mockResolvedValue([WORKSPACE]);
    mockedStoreBitbucketIntegration.mockResolvedValue({
      status: 'connected',
      integrationId: 'integration-id',
    });
    const state = await createOAuthState(`org_${ORGANIZATION_ID}`, USER_ID, undefined, {
      provider: 'bitbucket',
    });

    await callBitbucketCallbackImplementation(makeRequest(state));

    expect(mockedAssertOrganizationSso).toHaveBeenCalledWith(
      { browserSso: { ssoOrganizationId: 'org-source' } },
      ORGANIZATION_ID
    );
  });
});
