import { beforeEach, describe, expect, test } from '@jest/globals';
import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import { NextRequest, NextResponse } from 'next/server';
import { TRPCError } from '@trpc/server';
import { getUserFromAuth, readScopedUtsBrowserSession } from '@kilocode/web-shared/lib/user/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { consumeGitHubBotConsent, verifyGitHubBotLinkState } from '@/lib/bot/github-link-state';
import { exchangeGitHubOAuthCode } from '@/lib/integrations/platforms/github/adapter';
import { linkKiloUser } from '@/lib/bot-identity';
import type { PlatformBot } from '@/lib/bot';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import { checkInstallState, consumeInstallState } from '@/lib/integrations/github/install-state';
import { createAppShellFlowToken } from '@/lib/integrations/oauth/app-shell-flow';
import { bindAppShellSession } from '@/lib/app-shell/session';
import {
  bindGitHubIntegrationToCanonicalInstallation,
  connectVerifiedGitHubInstallation,
  observeGitHubInstallationLifecycle,
} from '@/lib/integrations/db/github-installations';
import type * as InstallStateModule from '@/lib/integrations/github/install-state';
import type * as CallbackRoute from './route';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  admin_action_audit_logs,
  github_install_states,
  kilocode_users,
  platform_integrations,
  type GitHubInstallState,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import {
  findGitHubBotLinkIntegrations,
  findIntegrationByInstallationId,
  findIntegrationByInstallationIdForOwner,
} from '@/lib/integrations/db/platform-integrations';
import { isOrganizationMember } from '@kilocode/worker-utils/account-access';
import { verifyGitHubInstallationAuthorization } from '@/lib/integrations/github/installation-authorization';
import { captureException, captureMessage } from '@sentry/nextjs';
import type { StateAdapter } from 'chat';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import {
  GITHUB_INSTALLATION_ADMINISTRATION_LISTING,
  GitHubListingBudgetExceededError,
} from '@/lib/integrations/platforms/github/listing-budget';

const mockState = { kind: 'state' } as unknown as StateAdapter;
const mockAssertOrganizationSso = jest.fn(
  async (_context: unknown, _organizationId: unknown) => undefined
);

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/organizations/organization-sso-policy'),
  assertOrganizationSso: (context: unknown, organizationId: unknown) =>
    mockAssertOrganizationSso(context, organizationId),
}));
jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  isUserBlacklistedByDomain: jest.fn(async () => false),
}));
jest.mock('@/lib/bot/github-link-state');
jest.mock('@/lib/bot-grants', () => ({
  enrollBotGrant: jest.fn(async () => 'linked'),
}));
jest.mock('@/lib/bot-identity');
jest.mock('@/lib/integrations/platforms/github/adapter');
jest.mock('@/lib/bot', () => {
  const bot = {
    initialize: jest.fn(async () => undefined),
    getState: jest.fn(() => mockState),
  };
  return { getBot: async () => bot, bot };
});
jest.mock('@octokit/rest', () => ({
  Octokit: jest.fn().mockImplementation(() => ({
    apps: {
      getInstallation: jest.fn(),
      listReposAccessibleToInstallation: jest.fn(),
    },
  })),
}));
jest.mock('@octokit/auth-app', () => ({
  createAppAuth: jest.fn(),
}));
jest.mock('@/lib/integrations/platforms/github/app-selector', () => ({
  getGitHubAppCredentials: jest.fn(() => ({
    appId: 'app-id',
    privateKey: 'private-key',
    clientId: 'client-id',
    clientSecret: 'client-secret',
    appName: 'KiloConnect',
    webhookSecret: 'webhook-secret',
  })),
}));
jest.mock('@/lib/integrations/github/installation-authorization', () => ({
  verifyGitHubInstallationAuthorization: jest.fn(async () => ({
    identity: { id: GITHUB_USER_ID, login: 'octocat' },
    candidate: {
      installationId: INSTALLATION_ID,
      accountId: '1',
      accountLogin: 'octocat',
      accountType: 'Organization',
    },
  })),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual('@kilocode/web-shared/routers/organizations/utils'),
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  createPendingIntegration: jest.fn(),
  findGitHubBotLinkIntegrations: jest.fn(),
  findIntegrationByInstallationId: jest.fn(),
  findIntegrationByInstallationIdForOwner: jest.fn(),
}));
jest.mock('@/lib/integrations/db/github-installations', () => ({
  connectVerifiedGitHubInstallation: jest.fn(),
  observeGitHubInstallationLifecycle: jest.fn(),
  bindGitHubIntegrationToCanonicalInstallation: jest.fn(),
  updateGitHubInstallationRepositories: jest.fn(),
  lockGitHubInstallationIdentity: jest.fn(async () => undefined),
}));
jest.mock('@/lib/integrations/db/predicates', () => ({
  effectiveAppTypeCondition: jest.fn(() => undefined),
}));
jest.mock('@kilocode/worker-utils/account-access', () => ({
  ...jest.requireActual('@kilocode/worker-utils/account-access'),
  isOrganizationMember: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
jest.mock('@/lib/integrations/github/install-state', () => ({
  checkInstallState: jest.fn(),
  consumeInstallState: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedVerifyGitHubBotLinkState = jest.mocked(verifyGitHubBotLinkState);
const mockedConsumeGitHubBotConsent = jest.mocked(consumeGitHubBotConsent);
const mockedExchangeGitHubOAuthCode = jest.mocked(exchangeGitHubOAuthCode);
const mockedLinkKiloUser = jest.mocked(linkKiloUser);
const bot = jest.requireMock<{ bot: PlatformBot<'github'> }>('@/lib/bot').bot;
const mockedBot = jest.mocked(bot);
const mockedFindIntegrationByInstallationId = jest.mocked(findIntegrationByInstallationId);
const mockedFindGitHubBotLinkIntegrations = jest.mocked(findGitHubBotLinkIntegrations);
const mockedFindIntegrationByInstallationIdForOwner = jest.mocked(
  findIntegrationByInstallationIdForOwner
);
const mockedCreateAppAuth = jest.mocked(createAppAuth);
const mockedOctokit = jest.mocked(Octokit);
const mockedIsOrganizationMember = jest.mocked(isOrganizationMember);
const mockedCheckInstallState = jest.mocked(checkInstallState);
const mockedConsumeInstallState = jest.mocked(consumeInstallState);
const mockedVerifyGitHubInstallationAuthorization = jest.mocked(
  verifyGitHubInstallationAuthorization
);
const mockedCaptureException = jest.mocked(captureException);
const mockedCaptureMessage = jest.mocked(captureMessage);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedObserveGitHubInstallationLifecycle = jest.mocked(observeGitHubInstallationLifecycle);
const mockedConnectVerifiedGitHubInstallation = jest.mocked(connectVerifiedGitHubInstallation);
const mockedBindGitHubIntegrationToCanonicalInstallation = jest.mocked(
  bindGitHubIntegrationToCanonicalInstallation
);

function mockConsumedInstallState(state: GitHubInstallState) {
  mockedConsumeInstallState.mockResolvedValue({ status: 'success', state });
}

const BOT_LINK_REDIRECT_URI = new URL('/api/integrations/github/callback', APP_URL).toString();
const USER_ID = 'oauth/test-callback-alice';
const OTHER_USER_ID = 'test-callback-bob';
const GITHUB_USER_ID = '12345';
const INSTALLATION_ID = '98765';
const INSTALL_STATE_TOKEN = 'valid-database-token-for-callback-tests';

beforeEach(() => {
  mockAssertOrganizationSso.mockReset();
  mockAssertOrganizationSso.mockResolvedValue(undefined);
  mockedCheckInstallState.mockReset();
  mockedCheckInstallState.mockResolvedValue({ status: 'unusable' });
  mockedConsumeInstallState.mockReset();
  mockedConsumeInstallState.mockResolvedValue({ status: 'unusable', reason: 'not_found' });
  mockedFindIntegrationByInstallationId.mockImplementation(
    async () =>
      ({
        id: '00000000-0000-4000-8000-000000000099',
        owned_by_user_id: USER_ID,
        owned_by_organization_id: null,
        github_app_type: 'standard',
      }) as never
  );
  mockedFindGitHubBotLinkIntegrations.mockImplementation(
    async () =>
      [
        {
          id: '00000000-0000-4000-8000-000000000099',
          owned_by_user_id: USER_ID,
          owned_by_organization_id: null,
          platform_installation_id: INSTALLATION_ID,
          github_app_type: 'standard',
        },
      ] as never
  );
  mockedFindIntegrationByInstallationIdForOwner.mockImplementation(
    async () =>
      ({
        id: '00000000-0000-4000-8000-000000000099',
      }) as never
  );
  mockedExchangeGitHubOAuthCode.mockResolvedValue({
    id: GITHUB_USER_ID,
    login: 'octocat',
    accessToken: 'ghu_test-token',
  });
  mockedVerifyGitHubInstallationAuthorization.mockResolvedValue({
    identity: { id: GITHUB_USER_ID, login: 'octocat' },
    candidate: {
      installationId: INSTALLATION_ID,
      accountId: '1',
      accountLogin: 'octocat',
      accountType: 'Organization',
    },
  });
  mockedConnectVerifiedGitHubInstallation.mockResolvedValue({
    ok: true,
    integrationId: '00000000-0000-4000-8000-000000000099',
  });
});

function makeRequest(pathWithQuery: string) {
  return new NextRequest(`http://localhost:3000${pathWithQuery}`);
}

function expectRedirectLocation(response: Response, expectedPathWithQuery: string) {
  const location = response.headers.get('location');
  expect(location).toBeTruthy();
  const url = new URL(location ?? '');
  expect(`${url.pathname}${url.search}`).toBe(expectedPathWithQuery);
}

describe('GET /api/integrations/github/callback bot link flow', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
    } as never);
    mockedVerifyGitHubBotLinkState.mockResolvedValue({
      userId: USER_ID,
      installationId: INSTALLATION_ID,
      callbackPath: '/github/link',
      platformIntegrationId: '00000000-0000-4000-8000-000000000099',
    });
    mockedExchangeGitHubOAuthCode.mockResolvedValue({
      id: GITHUB_USER_ID,
      login: 'octocat',
      accessToken: 'test-token',
    });
    mockedFindIntegrationByInstallationId.mockResolvedValue({
      owned_by_organization_id: 'org_1',
      owned_by_user_id: null,
      github_app_type: 'standard',
      metadata: null,
    } as never);
    mockedFindGitHubBotLinkIntegrations.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000099',
        owned_by_organization_id: 'org_1',
        owned_by_user_id: null,
        platform_installation_id: INSTALLATION_ID,
        github_app_type: 'standard',
      } as never,
    ]);
    mockedIsOrganizationMember.mockResolvedValue(true);
    mockedConsumeGitHubBotConsent.mockResolvedValue(true);
  });

  test('redirects unauthenticated bot-link callbacks to existing callback auth fallback', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(failureResult('Unauthorized'), { status: 401 }),
    } as never);

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/github/callback?code=abc&state=signed') as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/');
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('rejects invalid bot-link state without running installation callback logic', async () => {
    mockedVerifyGitHubBotLinkState.mockResolvedValue(null);

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/github/callback?code=abc&state=bad') as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/github-app?error=install_state_invalid');
    expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('rejects bot-link state user mismatches', async () => {
    mockedVerifyGitHubBotLinkState.mockResolvedValue({
      userId: OTHER_USER_ID,
      installationId: INSTALLATION_ID,
      callbackPath: '/github/link',
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/github/callback?code=abc&state=signed') as never
    );

    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toContain('started by another Kilo user');
    expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('rejects bot-link callbacks when the Kilo user cannot access the integration owner', async () => {
    mockedIsOrganizationMember.mockResolvedValue(false);

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/github/callback?code=abc&state=signed') as never
    );

    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toContain(
      'not a member of the organization that owns this GitHub integration'
    );
    expect(mockedFindGitHubBotLinkIntegrations).toHaveBeenCalledWith({
      installationId: INSTALLATION_ID,
      appType: 'standard',
      platformIntegrationId: '00000000-0000-4000-8000-000000000099',
    });
    expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('rejects bot-link callback when the integration owner differs from the credential tenant', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: '00000000-0000-4000-8000-000000000001',
    } as never);

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/github/callback?code=abc&state=signed') as never
    );

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedIsOrganizationMember).not.toHaveBeenCalled();
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockedConsumeGitHubBotConsent).not.toHaveBeenCalled();
    expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('rejects an organization bot-link callback when organization SSO is required', async () => {
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/github/callback?code=abc&state=signed') as never
    );

    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toContain('This organization requires SSO sign-in');
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, 'org_1');
    expect(mockedConsumeGitHubBotConsent).not.toHaveBeenCalled();
    expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('returns 503 when organization SSO policy is unavailable during bot linking', async () => {
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/github/callback?code=abc&state=signed') as never
    );

    expect(response.status).toBe(503);
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, 'org_1');
    expect(mockedConsumeGitHubBotConsent).not.toHaveBeenCalled();
    expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('links the OAuth-verified GitHub user per installation', async () => {
    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/github/callback?code=abc&state=signed') as never
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toContain('GitHub account octocat has been linked');
    // RFC 6749 section 4.1.3: the token request repeats the redirect_uri from
    // the authorization request in /github/link.
    expect(mockedExchangeGitHubOAuthCode).toHaveBeenCalledWith(
      'abc',
      'standard',
      undefined,
      BOT_LINK_REDIRECT_URI
    );
    expect(mockedFindGitHubBotLinkIntegrations).toHaveBeenCalledWith({
      installationId: INSTALLATION_ID,
      appType: 'standard',
      platformIntegrationId: '00000000-0000-4000-8000-000000000099',
    });
    expect(mockedIsOrganizationMember).toHaveBeenCalledWith(expect.anything(), 'org_1', USER_ID);
    expect(mockedBot.initialize).toHaveBeenCalled();
    expect(mockedLinkKiloUser).toHaveBeenCalledWith(
      mockState,
      {
        platform: 'github',
        teamId: INSTALLATION_ID,
        userId: GITHUB_USER_ID,
        githubAppType: 'standard',
      },
      USER_ID
    );
  });

  test('rejects a bot-link state without a signed platform integration id', async () => {
    mockedVerifyGitHubBotLinkState.mockResolvedValue({
      userId: USER_ID,
      installationId: INSTALLATION_ID,
      callbackPath: '/github/link',
    });
    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/github/callback?code=abc&state=signed') as never
    );
    expect(response.status).toBe(404);
    expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
  });

  test('routes a Lite bot-link callback through the Lite app identity', async () => {
    mockedVerifyGitHubBotLinkState.mockResolvedValue({
      userId: USER_ID,
      installationId: INSTALLATION_ID,
      callbackPath: '/github/link',
      githubAppType: 'lite',
      platformIntegrationId: '00000000-0000-4000-8000-000000000099',
    });
    mockedFindGitHubBotLinkIntegrations.mockResolvedValue([
      {
        id: '00000000-0000-4000-8000-000000000099',
        owned_by_organization_id: 'org_1',
        github_app_type: 'lite',
      } as never,
    ]);
    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/github/callback?code=abc&state=signed') as never
    );
    expect(response.status).toBe(200);
    expect(mockedFindGitHubBotLinkIntegrations).toHaveBeenCalledWith({
      installationId: INSTALLATION_ID,
      appType: 'lite',
      platformIntegrationId: '00000000-0000-4000-8000-000000000099',
    });
    expect(mockedExchangeGitHubOAuthCode).toHaveBeenCalledWith(
      'abc',
      'lite',
      undefined,
      BOT_LINK_REDIRECT_URI
    );
    expect(mockedLinkKiloUser).toHaveBeenCalledWith(
      mockState,
      expect.objectContaining({ githubAppType: 'lite' }),
      USER_ID
    );
  });

  test('rejects an integration whose app type does not match signed state', async () => {
    mockedFindGitHubBotLinkIntegrations.mockResolvedValue([]);

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/github/callback?code=abc&state=signed') as never
    );

    expect(response.status).toBe(404);
    expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
  });
});

describe('GET /api/integrations/github/callback installation flow', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    mockedGetUserFromAuth.mockResolvedValue({
      user: {
        id: USER_ID,
        google_user_email: 'mobile-e2e@example.com',
        google_user_name: 'Mobile E2E',
      },
      authFailedResponse: null,
    } as never);
    mockedCreateAppAuth.mockReturnValue(
      jest.fn(async () => ({ token: 'github-app-token' })) as never
    );
    mockedOctokit.mockImplementation(
      () =>
        ({
          apps: {
            getInstallation: jest.fn(async () => ({
              data: {
                account: { id: 12_345, login: 'securexg' },
                created_at: '2026-07-09T19:00:00.000Z',
                events: ['issues'],
                permissions: { contents: 'write' },
                repository_selection: 'all',
              },
            })),
            listReposAccessibleToInstallation: jest.fn(),
          },
        }) as never
    );
    mockConsumedInstallState({
      token: INSTALL_STATE_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'user',
      owner_id: USER_ID,
      github_app_type: 'standard',
      return_to: '/github-app',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });
  });

  test('associates an existing installation after GitHub updates its configuration', async () => {
    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=update&state=${INSTALL_STATE_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/github-app?github_install=success');
    expect(mockedConnectVerifiedGitHubInstallation).toHaveBeenCalledWith(
      { type: 'user', id: USER_ID },
      expect.objectContaining({
        platformInstallationId: INSTALLATION_ID,
        platformAccountLogin: 'securexg',
        kiloUserId: USER_ID,
        githubUserId: GITHUB_USER_ID,
      })
    );
  });
});

describe('GET /api/integrations/github/callback database-backed install flow', () => {
  const DB_TOKEN = 'valid-database-token-' + Date.now();

  beforeEach(() => {
    jest.clearAllMocks();

    mockedGetUserFromAuth.mockResolvedValue({
      user: {
        id: USER_ID,
        google_user_email: 'mobile-e2e@example.com',
        google_user_name: 'Mobile E2E',
      },
      authFailedResponse: null,
    } as never);
    mockedVerifyGitHubBotLinkState.mockResolvedValue(null);
    mockedCreateAppAuth.mockReturnValue(
      jest.fn(async () => ({ token: 'github-app-token' })) as never
    );
    mockedOctokit.mockImplementation(
      () =>
        ({
          apps: {
            getInstallation: jest.fn(async () => ({
              data: {
                account: { id: 12_345, login: 'securexg' },
                created_at: '2026-07-09T19:00:00.000Z',
                events: ['issues'],
                permissions: { contents: 'write' },
                repository_selection: 'all',
              },
            })),
            listReposAccessibleToInstallation: jest.fn(),
          },
        }) as never
    );
  });

  test('refuses an organization install whose credential targets another tenant', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000002';
    mockedGetUserFromAuth.mockResolvedValue({
      user: {
        id: USER_ID,
        google_user_email: 'mobile-e2e@example.com',
        google_user_name: 'Mobile E2E',
      },
      authFailedResponse: null,
      signedOrganizationId: '00000000-0000-4000-8000-000000000001',
    } as never);
    mockedCheckInstallState.mockResolvedValue({
      status: 'valid',
      ownerType: 'org',
      ownerId: organizationId,
    });
    mockConsumedInstallState({
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'org',
      owner_id: organizationId,
      github_app_type: 'standard',
      return_to: null,
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${DB_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedCheckInstallState).toHaveBeenCalledWith(DB_TOKEN, USER_ID);
    expect(mockedConsumeInstallState).not.toHaveBeenCalled();
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockedCreateAppAuth).not.toHaveBeenCalled();
    expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
  });

  test('refuses an organization install when the credential is personal-scope-only', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000002';
    mockedGetUserFromAuth.mockResolvedValue({
      user: {
        id: USER_ID,
        google_user_email: 'mobile-e2e@example.com',
        google_user_name: 'Mobile E2E',
      },
      authFailedResponse: null,
      utsPersonalScopeOnly: true,
    } as never);
    mockedCheckInstallState.mockResolvedValue({
      status: 'valid',
      ownerType: 'org',
      ownerId: organizationId,
    });
    mockConsumedInstallState({
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'org',
      owner_id: organizationId,
      github_app_type: 'standard',
      return_to: null,
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${DB_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(mockedCheckInstallState).toHaveBeenCalledWith(DB_TOKEN, USER_ID);
    expect(mockedConsumeInstallState).not.toHaveBeenCalled();
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
  });

  test('a tenant mismatch leaves a real install state unconsumed', async () => {
    const stateModule = jest.requireActual<typeof InstallStateModule>(
      '@/lib/integrations/github/install-state'
    );
    const initiatorId = `oauth/callback-tenant-${randomUUID()}`;
    const organizationId = '00000000-0000-4000-8000-000000000002';
    await db.insert(kilocode_users).values({
      id: initiatorId,
      google_user_email: `callback-tenant-${randomUUID()}@example.com`,
      google_user_name: 'Test Tenant Initiator',
      google_user_image_url: '',
      stripe_customer_id: 'cus_test_callback_tenant',
    });
    try {
      const token = await stateModule.createInstallState({
        kiloUserId: initiatorId,
        ownerType: 'org',
        ownerId: organizationId,
        githubAppType: 'standard',
      });
      mockedGetUserFromAuth.mockResolvedValue({
        user: {
          id: initiatorId,
          google_user_email: 'test@example.com',
          google_user_name: 'Test',
        },
        authFailedResponse: null,
        signedOrganizationId: '00000000-0000-4000-8000-000000000001',
      } as never);
      mockedCheckInstallState.mockImplementation(stateModule.checkInstallState);
      mockedConsumeInstallState.mockImplementation(stateModule.consumeInstallState);
      const { GET } = await import('./route');
      const response = await GET(
        makeRequest(
          `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${token}&code=abc`
        ) as never
      );
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
      const [state] = await db
        .select({ consumedAt: github_install_states.consumed_at })
        .from(github_install_states)
        .where(eq(github_install_states.token, token));
      expect(state).toEqual({ consumedAt: null });
      expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
    } finally {
      await db.delete(kilocode_users).where(eq(kilocode_users.id, initiatorId));
    }
  });

  test('completes a callback using a valid database-minted token', async () => {
    mockConsumedInstallState({
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'user',
      owner_id: USER_ID,
      github_app_type: 'standard',
      return_to: '/github-app',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${DB_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/github-app?github_install=success');
    // The token consumed by the callback must be bare — no return suffix.
    expect(DB_TOKEN).not.toContain('|');
    expect(DB_TOKEN).not.toContain('return');
    expect(mockedConsumeInstallState).toHaveBeenCalledWith(DB_TOKEN, USER_ID);
    expect(mockedConnectVerifiedGitHubInstallation).toHaveBeenCalledWith(
      { type: 'user', id: USER_ID },
      expect.objectContaining({
        platformInstallationId: INSTALLATION_ID,
        kiloUserId: USER_ID,
        githubUserId: GITHUB_USER_ID,
      })
    );
  });

  test('consumes a bare token and rejects suffixed tokens (producer-shaped state)', async () => {
    // Simulate the real DB: only the bare token returns a row.
    // A suffixed token never matches the stored bare token.
    const mockRow: GitHubInstallState = {
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'user',
      owner_id: USER_ID,
      github_app_type: 'standard',
      return_to: '/github-app',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    };
    mockedConsumeInstallState.mockImplementation(async (token: string) => {
      return token === DB_TOKEN
        ? { status: 'success', state: mockRow }
        : { status: 'unusable', reason: 'not_found' };
    });

    const { GET } = await import('./route');

    const suffixed = `${DB_TOKEN}|return=${encodeURIComponent('/github-app')}`;
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${encodeURIComponent(suffixed)}`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/github-app?error=install_state_invalid');
    expect(mockedConsumeInstallState).toHaveBeenCalledWith(suffixed, USER_ID);
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
  });

  test('rejects foreign state before any GitHub or integration side effects', async () => {
    mockedConsumeInstallState.mockResolvedValue({
      status: 'user_mismatch',
      organizationId: 'test-organization',
      returnTo: null,
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${DB_TOKEN}`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/github-app?error=install_state_user_mismatch');
    expect(mockedConsumeInstallState).toHaveBeenCalledWith(DB_TOKEN, USER_ID);
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
    expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
    expect(mockedCreateAppAuth).not.toHaveBeenCalled();
    expect(mockedOctokit).not.toHaveBeenCalled();
    expect(mockedVerifyGitHubInstallationAuthorization).not.toHaveBeenCalled();
    expect(mockedVerifyGitHubBotLinkState).not.toHaveBeenCalled();
    const { createPendingIntegration } =
      await import('@/lib/integrations/db/platform-integrations');
    expect(createPendingIntegration).not.toHaveBeenCalled();
    expect(mockedCaptureMessage).toHaveBeenCalledWith(
      'GitHub install state presented by different user',
      {
        level: 'warning',
        tags: { endpoint: 'github/callback', source: 'install_state_user_mismatch' },
      }
    );
  });

  test('redirects with fromApp=1 when user mismatch on app-initiated state', async () => {
    mockedConsumeInstallState.mockResolvedValue({
      status: 'user_mismatch',
      organizationId: null,
      returnTo: '/cloud/sessions',
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${DB_TOKEN}`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/github-app?error=install_state_user_mismatch&fromApp=1');
    expect(mockedConsumeInstallState).toHaveBeenCalledWith(DB_TOKEN, USER_ID);
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
  });

  test('a callback after a session switch leaves real state usable by its initiator', async () => {
    const stateModule = jest.requireActual<typeof InstallStateModule>(
      '@/lib/integrations/github/install-state'
    );
    const initiatorId = `oauth/callback-db-${randomUUID()}`;
    await db.insert(kilocode_users).values({
      id: initiatorId,
      google_user_email: `callback-db-${randomUUID()}@example.com`,
      google_user_name: 'Test Initiator',
      google_user_image_url: '',
      stripe_customer_id: 'cus_test_callback',
    });
    try {
      const token = await stateModule.createInstallState({
        kiloUserId: initiatorId,
        ownerType: 'user',
        ownerId: initiatorId,
        githubAppType: 'standard',
        returnTo: '/cloud/sessions',
      });
      await expect(stateModule.checkInstallState(token, initiatorId)).resolves.toEqual({
        status: 'valid',
        ownerType: 'user',
        ownerId: initiatorId,
      });
      mockedConsumeInstallState.mockImplementation(stateModule.consumeInstallState);
      const { GET } = await import('./route');
      const callbackPath = `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${token}&code=test-code`;
      const rejected = await GET(makeRequest(callbackPath));
      expectRedirectLocation(rejected, '/github-app?error=install_state_user_mismatch&fromApp=1');
      const [state] = await db
        .select({ consumedAt: github_install_states.consumed_at })
        .from(github_install_states)
        .where(eq(github_install_states.token, token));
      expect(state).toEqual({ consumedAt: null });
      expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
      expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
      expect(mockedOctokit).not.toHaveBeenCalled();

      mockedGetUserFromAuth.mockResolvedValue({
        user: { id: initiatorId, google_user_email: 'test@example.com', google_user_name: 'Test' },
        authFailedResponse: null,
      } as never);
      const accepted = await GET(makeRequest(callbackPath));
      expectRedirectLocation(accepted, '/github-app?fromApp=1&github_install=success');
      expect(mockedConnectVerifiedGitHubInstallation).toHaveBeenCalledTimes(1);
      expect(mockedConnectVerifiedGitHubInstallation).toHaveBeenCalledWith(
        { type: 'user', id: initiatorId },
        expect.objectContaining({ platformInstallationId: INSTALLATION_ID })
      );
      const replayed = await GET(makeRequest(callbackPath));
      expectRedirectLocation(replayed, '/github-app?error=install_state_invalid');
      expect(mockedConnectVerifiedGitHubInstallation).toHaveBeenCalledTimes(1);
    } finally {
      await db.delete(kilocode_users).where(eq(kilocode_users.id, initiatorId));
    }
  });

  test('preserves organization recovery context for an app-initiated mismatch', async () => {
    mockedConsumeInstallState.mockResolvedValue({
      status: 'user_mismatch',
      organizationId: 'test-organization',
      returnTo: '/cloud/sessions',
    });
    const { GET } = await import('./route');
    const response = await GET(makeRequest(`/api/integrations/github/callback?state=${DB_TOKEN}`));
    expectRedirectLocation(
      response,
      '/github-app?error=install_state_user_mismatch&fromApp=1&organizationId=test-organization'
    );
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
  });

  test.each(['consumed', 'expired', 'not_found', 'unavailable'] as const)(
    'recovers a %s token without OAuth or installation writes',
    async reason => {
      mockedConsumeInstallState.mockResolvedValue({ status: 'unusable', reason });

      const { GET } = await import('./route');
      const response = await GET(
        makeRequest(
          `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${DB_TOKEN}&code=synthetic-oauth-code&organizationId=untrusted-org&fromApp=1`
        ) as never
      );

      expect(response.status).toBe(307);
      expectRedirectLocation(response, '/github-app?error=install_state_invalid');
      expect(mockedConsumeInstallState).toHaveBeenCalledWith(DB_TOKEN, USER_ID);
      expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
      expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
      expect(mockedCreateAppAuth).not.toHaveBeenCalled();
      const { createPendingIntegration } =
        await import('@/lib/integrations/db/platform-integrations');
      expect(createPendingIntegration).not.toHaveBeenCalled();
      expect(mockedCaptureMessage).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          level: reason === 'expired' || reason === 'consumed' ? 'info' : 'warning',
          extra: expect.objectContaining({ stateClass: 'install_token', rejectionReason: reason }),
        })
      );
      const diagnostics = JSON.stringify(mockedCaptureMessage.mock.calls);
      for (const value of [DB_TOKEN, USER_ID, INSTALLATION_ID]) {
        expect(diagnostics).not.toContain(value);
      }
    }
  );

  test('treats a prefixed state as opaque when it matches a database token', async () => {
    const PREFIXED_DB_TOKEN = `user_${DB_TOKEN}`;
    mockConsumedInstallState({
      token: PREFIXED_DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'org',
      owner_id: 'org-db-owner',
      github_app_type: 'standard',
      return_to: '/github-app',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${PREFIXED_DB_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/github-app?github_install=success');
    expect(mockedConsumeInstallState).toHaveBeenCalledWith(PREFIXED_DB_TOKEN, USER_ID);
    // The owner always comes from the database row, never from token contents.
    expect(mockedConnectVerifiedGitHubInstallation).toHaveBeenCalledWith(
      { type: 'org', id: 'org-db-owner' },
      expect.objectContaining({ platformInstallationId: INSTALLATION_ID })
    );
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      'org-db-owner',
      ['owner', 'admin']
    );
  });

  test('refuses an organization install when the live SSO policy denies a non-SSO web session', async () => {
    const orgId = 'org-sso-required';
    mockConsumedInstallState({
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'org',
      owner_id: orgId,
      github_app_type: 'standard',
      return_to: `/organizations/${orgId}/integrations/github`,
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${DB_TOKEN}&code=abc`
      ) as never
    );

    expectRedirectLocation(
      response,
      `/organizations/${orgId}/integrations/github?error=sso_required`
    );
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      orgId,
      ['owner', 'admin']
    );
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, orgId);
    expect(mockedCreateAppAuth).not.toHaveBeenCalled();
    expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  test('fails closed when organization SSO policy is unavailable during an install', async () => {
    const orgId = 'org-sso-unavailable';
    mockConsumedInstallState({
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'org',
      owner_id: orgId,
      github_app_type: 'standard',
      return_to: `/organizations/${orgId}/integrations/github`,
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${DB_TOKEN}&code=abc`
      ) as never
    );

    expectRedirectLocation(response, '/?error=installation_failed');
    expect(mockedCreateAppAuth).not.toHaveBeenCalled();
    expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
  });

  test('revalidates organization management access before storing an installation', async () => {
    mockConsumedInstallState({
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'org',
      owner_id: 'org-demoted',
      github_app_type: 'standard',
      return_to: '/organizations/org-demoted/integrations/github',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });
    mockedEnsureMemberOrganizationAccess.mockRejectedValueOnce(
      new Error('Organization role required')
    );

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${DB_TOKEN}`
      ) as never
    );

    expectRedirectLocation(response, '/?error=installation_failed');
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
  });

  test('handles a database-minted token with returnTo', async () => {
    mockConsumedInstallState({
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'org',
      owner_id: 'org-456',
      github_app_type: 'lite',
      return_to: '/organizations/org-456/integrations/github',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });

    // Override to return the matching org owner
    jest.doMock('@kilocode/web-shared/routers/organizations/utils', () => ({
      ensureMemberOrganizationAccess: jest.fn(),
    }));

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${DB_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(
      response,
      '/organizations/org-456/integrations/github?github_install=success'
    );
  });

  test('redirects to /github-app fallback (not /cloud/sessions) for app-initiated success', async () => {
    mockConsumedInstallState({
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'user',
      owner_id: USER_ID,
      github_app_type: 'standard',
      // App-initiated: return_to is /cloud/sessions — claimed UL route.
      return_to: '/cloud/sessions',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${DB_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    // Must redirect to /github-app fallback page, not /cloud/sessions.
    expectRedirectLocation(response, '/github-app?fromApp=1&github_install=success');
    expect(mockedConnectVerifiedGitHubInstallation).toHaveBeenCalled();
  });

  test('redirects to /github-app fallback for app-initiated pending approval', async () => {
    mockConsumedInstallState({
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'user',
      owner_id: USER_ID,
      github_app_type: 'standard',
      return_to: '/cloud/sessions',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });

    const { createPendingIntegration } =
      await import('@/lib/integrations/db/platform-integrations');
    const mockedCreatePending = jest.mocked(createPendingIntegration);
    mockedCreatePending.mockResolvedValue(undefined as never);

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=request&state=${DB_TOKEN}`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/github-app?fromApp=1&github_pending_approval=true');
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
  });

  test.each([
    ['an absent', ''],
    ['an unknown', '&setup_action=reinstall'],
  ])('refuses %s setup action before any App-authenticated call', async (_label, query) => {
    mockConsumedInstallState({
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'user',
      owner_id: USER_ID,
      github_app_type: 'standard',
      return_to: '/cloud/sessions',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}${query}&state=${DB_TOKEN}`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/github-app?fromApp=1&error=installation_failed');
    expect(mockedOctokit).not.toHaveBeenCalled();
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
  });

  test('rejects non-/cloud/ returnTo as non-app (no fallback redirect)', async () => {
    // A non-app returnTo must not trigger the /github-app fallback.
    mockConsumedInstallState({
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'org',
      owner_id: 'org-attacker',
      github_app_type: 'standard',
      return_to: '/organizations/org-attacker/integrations/github',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });

    jest.doMock('@kilocode/web-shared/routers/organizations/utils', () => ({
      ensureMemberOrganizationAccess: jest.fn(),
    }));

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${DB_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    // Non-app returnTo: redirect to integration path, not /github-app.
    expectRedirectLocation(
      response,
      '/organizations/org-attacker/integrations/github?github_install=success'
    );
  });

  test('app-initiated installation_already_claimed redirects to /github-app fallback', async () => {
    mockConsumedInstallState({
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'user',
      owner_id: USER_ID,
      github_app_type: 'standard',
      return_to: '/cloud/sessions',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });
    mockedConnectVerifiedGitHubInstallation.mockResolvedValue({
      ok: false,
      reason: 'claimed_by_other_owner',
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${DB_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/github-app?fromApp=1&error=installation_already_claimed');
  });

  test('app-initiated missing_installation_id redirects to /github-app fallback', async () => {
    mockConsumedInstallState({
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'user',
      owner_id: USER_ID,
      github_app_type: 'standard',
      return_to: '/cloud/sessions',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?setup_action=install&state=${DB_TOKEN}`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/github-app?fromApp=1&error=missing_installation_id');
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
  });

  test('app-initiated installation_not_found redirects to /github-app fallback', async () => {
    mockConsumedInstallState({
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'user',
      owner_id: USER_ID,
      github_app_type: 'standard',
      return_to: '/cloud/sessions',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });
    mockedOctokit.mockImplementation(
      () =>
        ({
          apps: {
            getInstallation: jest.fn(async () => {
              const err = Object.assign(new Error('Not Found'), { status: 404 });
              throw err;
            }),
            listReposAccessibleToInstallation: jest.fn(),
          },
        }) as never
    );

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${DB_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/github-app?fromApp=1&error=installation_not_found');
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
  });

  test('ambiguous app-initiated pending request returns successful pending no-op', async () => {
    mockConsumedInstallState({
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'user',
      owner_id: USER_ID,
      github_app_type: 'standard',
      return_to: '/cloud/sessions',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=request&state=${DB_TOKEN}`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/github-app?fromApp=1&github_pending_approval=true');
  });

  test('app-initiated org success preserves organizationId on redirect', async () => {
    const ORG_ID = 'org-789';
    mockConsumedInstallState({
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'org',
      owner_id: ORG_ID,
      github_app_type: 'standard',
      return_to: '/cloud/sessions',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });

    jest.doMock('@kilocode/web-shared/routers/organizations/utils', () => ({
      ensureMemberOrganizationAccess: jest.fn(),
    }));

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${DB_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(
      response,
      `/github-app?fromApp=1&github_install=success&organizationId=${ORG_ID}`
    );
    expect(mockedConnectVerifiedGitHubInstallation).toHaveBeenCalled();
  });

  test('app-initiated user success omits organizationId', async () => {
    mockConsumedInstallState({
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'user',
      owner_id: USER_ID,
      github_app_type: 'standard',
      return_to: '/cloud/sessions',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${DB_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    // No organizationId for user-scoped install.
    expectRedirectLocation(response, '/github-app?fromApp=1&github_install=success');
    expect(mockedObserveGitHubInstallationLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({ installationId: INSTALLATION_ID, state: 'active' })
    );
    expect(mockedBindGitHubIntegrationToCanonicalInstallation).toHaveBeenCalledWith({
      integrationId: '00000000-0000-4000-8000-000000000099',
      installationId: INSTALLATION_ID,
      appType: 'standard',
    });
  });

  test('app-initiated org pending approval preserves organizationId', async () => {
    const ORG_ID = 'org-pending';
    mockConsumedInstallState({
      token: DB_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'org',
      owner_id: ORG_ID,
      github_app_type: 'standard',
      return_to: '/cloud/sessions',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });

    const { createPendingIntegration } =
      await import('@/lib/integrations/db/platform-integrations');
    const mockedCreatePending = jest.mocked(createPendingIntegration);
    mockedCreatePending.mockResolvedValue(undefined as never);

    jest.doMock('@kilocode/web-shared/routers/organizations/utils', () => ({
      ensureMemberOrganizationAccess: jest.fn(),
    }));

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=request&state=${DB_TOKEN}`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(
      response,
      `/github-app?fromApp=1&github_pending_approval=true&organizationId=${ORG_ID}`
    );
  });

  test('does not block an install when a shared tenant already owns the installation', async () => {
    const competitorId = `oauth/cb-shared-competitor-${randomUUID()}`;
    await db.insert(kilocode_users).values({
      id: competitorId,
      google_user_email: `cb-shared-competitor-${randomUUID()}@example.com`,
      google_user_name: 'Shared Competitor',
      google_user_image_url: '',
      stripe_customer_id: 'cus_cb_shared_competitor',
    });
    const inserted = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: competitorId,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: INSTALLATION_ID,
        github_app_type: 'standard',
        integration_status: 'active',
        repository_access: 'all',
      })
      .returning();
    const competitor = inserted[0];
    if (!competitor) throw new Error('Expected the competing association');

    try {
      mockConsumedInstallState({
        token: DB_TOKEN,
        kilo_user_id: USER_ID,
        owner_type: 'user',
        owner_id: USER_ID,
        github_app_type: 'standard',
        return_to: '/github-app',
        expires_at: new Date(Date.now() + 300_000).toISOString(),
        consumed_at: null,
        created_at: new Date().toISOString(),
      });
      mockedConnectVerifiedGitHubInstallation.mockResolvedValue({
        ok: true,
        integrationId: '00000000-0000-4000-8000-0000000000aa',
      });

      const { GET } = await import('./route');
      const response = await GET(
        makeRequest(
          `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${DB_TOKEN}&code=abc`
        ) as never
      );

      expect(response.status).toBe(307);
      expectRedirectLocation(response, '/github-app?github_install=success');
      expect(mockedConnectVerifiedGitHubInstallation).toHaveBeenCalledWith(
        { type: 'user', id: USER_ID },
        expect.objectContaining({ platformInstallationId: INSTALLATION_ID })
      );
    } finally {
      await db.delete(platform_integrations).where(eq(platform_integrations.id, competitor.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, competitorId));
    }
  });
});

describe('GET /api/integrations/github/callback plaintext state rejection', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    mockedGetUserFromAuth.mockResolvedValue({
      user: {
        id: USER_ID,
        google_user_email: 'mobile-e2e@example.com',
        google_user_name: 'Mobile E2E',
      },
      authFailedResponse: null,
    } as never);
    mockedVerifyGitHubBotLinkState.mockResolvedValue(null);
    mockedConsumeInstallState.mockResolvedValue({ status: 'unusable', reason: 'not_found' });
  });

  test.each(['org_', 'user_'])('always rejects %s prefixed plaintext state', async prefix => {
    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${prefix}${USER_ID}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/github-app?error=install_state_invalid');
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
    expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
    expect(mockedCreateAppAuth).not.toHaveBeenCalled();
    const serializedMessage = JSON.stringify(mockedCaptureMessage.mock.calls);
    expect(serializedMessage).not.toContain(`${prefix}${USER_ID}`);
    expect(serializedMessage).toContain('state_not_bot_link_or_install_token');
  });
});

describe('GET /api/integrations/github/callback admin proof', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    mockedGetUserFromAuth.mockResolvedValue({
      user: {
        id: USER_ID,
        google_user_email: 'mobile-e2e@example.com',
        google_user_name: 'Mobile E2E',
      },
      authFailedResponse: null,
    } as never);
    mockedVerifyGitHubBotLinkState.mockResolvedValue(null);
    mockConsumedInstallState({
      token: INSTALL_STATE_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'user',
      owner_id: USER_ID,
      github_app_type: 'standard',
      return_to: null,
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });
    mockedCreateAppAuth.mockReturnValue(
      jest.fn(async () => ({ token: 'github-app-token' })) as never
    );
    mockedOctokit.mockImplementation(
      () =>
        ({
          apps: {
            getInstallation: jest.fn(async () => ({
              data: {
                account: { id: 12_345, login: 'securexg' },
                created_at: '2026-07-09T19:00:00.000Z',
                events: ['issues'],
                permissions: { contents: 'write' },
                repository_selection: 'all',
              },
            })),
            listReposAccessibleToInstallation: jest.fn(),
          },
        }) as never
    );
    mockedVerifyGitHubInstallationAuthorization.mockResolvedValue({
      identity: { id: GITHUB_USER_ID, login: 'octocat' },
      candidate: {
        installationId: INSTALLATION_ID,
        accountId: '1',
        accountLogin: 'octocat',
        accountType: 'Organization',
      },
    });
    mockedExchangeGitHubOAuthCode.mockResolvedValue({
      id: GITHUB_USER_ID,
      login: 'octocat',
      accessToken: 'ghu_test-token',
    });
  });

  test('rejects an install when code is absent', async () => {
    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${INSTALL_STATE_TOKEN}`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, `/integrations/github?error=not_installation_admin`);
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
    expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
    expect(mockedVerifyGitHubInstallationAuthorization).not.toHaveBeenCalled();
    expect(mockedCreateAppAuth).not.toHaveBeenCalled();
  });

  test('completes an install when code is present and the user is authorized', async () => {
    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${INSTALL_STATE_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, `/integrations/github?success=installed`);
    expect(mockedExchangeGitHubOAuthCode).toHaveBeenCalledWith('abc', 'standard');
    expect(mockedVerifyGitHubInstallationAuthorization).toHaveBeenCalledWith({
      accessToken: 'ghu_test-token',
      expectedAppId: 'app-id',
      installationId: INSTALLATION_ID,
      githubAppType: 'standard',
    });
    expect(mockedConnectVerifiedGitHubInstallation).toHaveBeenCalledWith(
      { type: 'user', id: USER_ID },
      expect.objectContaining({
        kiloUserId: USER_ID,
        githubUserId: GITHUB_USER_ID,
        accountType: 'Organization',
        platformInstallationId: INSTALLATION_ID,
      })
    );
  });

  test('redirects with installation_unavailable when the installation itself refuses completion', async () => {
    mockedConnectVerifiedGitHubInstallation.mockResolvedValue({
      ok: false,
      reason: 'installation_unavailable',
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${INSTALL_STATE_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, `/integrations/github?error=installation_unavailable`);
  });

  test('redirects with installation_unavailable for a suspended installation and writes nothing', async () => {
    mockedOctokit.mockImplementation(
      () =>
        ({
          apps: {
            getInstallation: jest.fn(async () => ({
              data: {
                account: { id: 12_345, login: 'securexg' },
                created_at: '2026-07-09T19:00:00.000Z',
                events: ['issues'],
                permissions: { contents: 'write' },
                repository_selection: 'all',
                suspended_at: '2026-11-20T08:00:00.000Z',
                suspended_by: { login: 'octocat' },
              },
            })),
            listReposAccessibleToInstallation: jest.fn(),
          },
        }) as never
    );

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${INSTALL_STATE_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, `/integrations/github?error=installation_unavailable`);
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
    expect(mockedObserveGitHubInstallationLifecycle).not.toHaveBeenCalled();
  });

  test('redirects with installation_unavailable for a suspended installation when the connection is app-initiated', async () => {
    mockConsumedInstallState({
      token: INSTALL_STATE_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'user',
      owner_id: USER_ID,
      github_app_type: 'standard',
      return_to: '/cloud/sessions',
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });
    mockedOctokit.mockImplementation(
      () =>
        ({
          apps: {
            getInstallation: jest.fn(async () => ({
              data: {
                account: { id: 12_345, login: 'securexg' },
                created_at: '2026-07-09T19:00:00.000Z',
                events: ['issues'],
                permissions: { contents: 'write' },
                repository_selection: 'all',
                suspended_at: '2026-11-20T08:00:00.000Z',
                suspended_by: { login: 'octocat' },
              },
            })),
            listReposAccessibleToInstallation: jest.fn(),
          },
        }) as never
    );

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${INSTALL_STATE_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/github-app?fromApp=1&error=installation_unavailable');
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
  });

  test('rejects an install when installation authorization fails', async () => {
    mockedVerifyGitHubInstallationAuthorization.mockResolvedValue(null);

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${INSTALL_STATE_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, `/integrations/github?error=not_installation_admin`);
    expect(mockedExchangeGitHubOAuthCode).toHaveBeenCalled();
    expect(mockedVerifyGitHubInstallationAuthorization).toHaveBeenCalled();
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
    expect(mockedCreateAppAuth).not.toHaveBeenCalled();
  });

  test('rejects an install when code exchange fails', async () => {
    mockedExchangeGitHubOAuthCode.mockRejectedValue(new Error('Token exchange failed'));

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${INSTALL_STATE_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, `/integrations/github?error=not_installation_admin`);
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
    expect(mockedCreateAppAuth).not.toHaveBeenCalled();
  });

  test('reports the authorization listing outcome at the page bound', async () => {
    mockedVerifyGitHubInstallationAuthorization.mockRejectedValue(
      new GitHubListingBudgetExceededError(
        'GitHub pagination limit exceeded: installation administration listing returned more than 100 pages',
        GITHUB_INSTALLATION_ADMINISTRATION_LISTING
      )
    );

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${INSTALL_STATE_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, `/integrations/github?error=installation_listing_too_large`);
    expect(mockedVerifyGitHubInstallationAuthorization).toHaveBeenCalled();
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
  });

  test('rejects a membership read at the bound as a non-admin install', async () => {
    mockedVerifyGitHubInstallationAuthorization.mockRejectedValue(
      new GitHubListingBudgetExceededError(
        'GitHub pagination limit exceeded: GitHub organization membership listing returned more than 100 pages',
        'GitHub organization membership listing'
      )
    );

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${INSTALL_STATE_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, `/integrations/github?error=not_installation_admin`);
    expect(mockedVerifyGitHubInstallationAuthorization).toHaveBeenCalled();
    expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
  });

  test('redirects with installation_already_claimed when verified connection detects cross-owner claim', async () => {
    mockedConnectVerifiedGitHubInstallation.mockResolvedValue({
      ok: false,
      reason: 'claimed_by_other_owner',
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${INSTALL_STATE_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, `/integrations/github?error=installation_already_claimed`);
  });

  test('redirects when multiple installations are disabled for the organization', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    mockConsumedInstallState({
      token: INSTALL_STATE_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'org',
      owner_id: organizationId,
      github_app_type: 'standard',
      return_to: null,
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });
    mockedConnectVerifiedGitHubInstallation.mockResolvedValue({
      ok: false,
      reason: 'multiple_installations_disabled',
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${INSTALL_STATE_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(
      response,
      `/organizations/${organizationId}/integrations/github?error=multiple_installations_disabled`
    );
  });

  test('logs distinct messages for code-absent vs non-admin', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    // Case 1: code absent — should log code_absent.
    const { GET } = await import('./route');
    await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${INSTALL_STATE_TOKEN}`
      ) as never
    );

    const codeAbsentLogs = logSpy.mock.calls.filter(
      (call: unknown[]) =>
        typeof call[0] === 'string' && (call[0] as string).includes('[github_admin_proof')
    );
    expect(codeAbsentLogs.length).toBeGreaterThan(0);
    expect(codeAbsentLogs[0][0]).toContain('code_absent');
    expect(codeAbsentLogs[0][0]).not.toContain('fail_non_admin');

    logSpy.mockClear();

    // Case 2: code present but non-admin — should log fail_non_admin.
    mockedVerifyGitHubInstallationAuthorization.mockResolvedValue(null);
    await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${INSTALL_STATE_TOKEN}&code=abc`
      ) as never
    );

    const nonAdminLogs = logSpy.mock.calls.filter(
      (call: unknown[]) =>
        typeof call[0] === 'string' && (call[0] as string).includes('[github_admin_proof')
    );
    expect(nonAdminLogs.length).toBeGreaterThan(0);
    expect(nonAdminLogs[0][0]).toContain('fail_non_admin');
    expect(nonAdminLogs[0][0]).not.toContain('code_absent');

    logSpy.mockRestore();
  });

  test('refuses an organization install by a Kilo admin without a manage membership and records no staff elevation', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const organizationId = randomUUID();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null } as never);
    mockConsumedInstallState({
      token: INSTALL_STATE_TOKEN,
      kilo_user_id: admin.id,
      owner_type: 'org',
      owner_id: organizationId,
      github_app_type: 'standard',
      return_to: `/organizations/${organizationId}/integrations/github#repositories`,
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });
    mockedEnsureMemberOrganizationAccess.mockRejectedValueOnce(
      new Error('Organization role required')
    );

    try {
      const { GET } = await import('./route');
      const response = await GET(
        makeRequest(
          `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${INSTALL_STATE_TOKEN}&code=abc`
        ) as never
      );

      expectRedirectLocation(response, '/?error=installation_failed');
      expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
        expect.objectContaining({ id: admin.id }),
        organizationId,
        ['owner', 'admin']
      );
      expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
      expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
      expect(
        await db
          .select()
          .from(admin_action_audit_logs)
          .where(eq(admin_action_audit_logs.actor_id, admin.id))
      ).toEqual([]);
    } finally {
      await db
        .delete(admin_action_audit_logs)
        .where(eq(admin_action_audit_logs.actor_id, admin.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, admin.id));
    }
  });
});

describe('GET /api/integrations/github/callback Sentry redaction', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    mockedGetUserFromAuth.mockResolvedValue({
      user: {
        id: USER_ID,
        google_user_email: 'mobile-e2e@example.com',
        google_user_name: 'Mobile E2E',
      },
      authFailedResponse: null,
    } as never);
    mockedVerifyGitHubBotLinkState.mockResolvedValue(null);
    mockedConsumeInstallState.mockResolvedValue({ status: 'unusable', reason: 'not_found' });
    mockedCreateAppAuth.mockReturnValue(
      jest.fn(async () => ({ token: 'github-app-token' })) as never
    );
    mockedOctokit.mockImplementation(
      () =>
        ({
          apps: {
            getInstallation: jest.fn(async () => ({
              data: {
                account: { id: 12_345, login: 'securexg' },
                created_at: '2026-07-09T19:00:00.000Z',
                events: ['issues'],
                permissions: { contents: 'write' },
                repository_selection: 'all',
              },
            })),
            listReposAccessibleToInstallation: jest.fn(),
          },
        }) as never
    );
  });

  test('unrecognized-state warning does not include the raw state token', async () => {
    const RAW_TOKEN = `sentry-redaction-unknown-${Date.now()}`;
    mockedConsumeInstallState.mockResolvedValue({ status: 'unusable', reason: 'not_found' });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${RAW_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/github-app?error=install_state_invalid');
    expect(mockedCaptureMessage).toHaveBeenCalled();
    const serializedMessage = JSON.stringify(mockedCaptureMessage.mock.calls);
    // The raw state is a bearer token and must never reach Sentry.
    expect(serializedMessage).not.toContain(RAW_TOKEN);
    expect(serializedMessage).toContain('install_token');
    expect(serializedMessage).toContain('state_not_bot_link_or_install_token');
    expect(serializedMessage).not.toContain(INSTALLATION_ID);
    expect(serializedMessage).toContain('not_found');
  });

  test('catch-path exception does not include the raw state token', async () => {
    const RAW_TOKEN = `sentry-redaction-catch-${Date.now()}`;
    mockConsumedInstallState({
      token: RAW_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'user',
      owner_id: USER_ID,
      github_app_type: 'standard',
      return_to: null,
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });
    mockedOctokit.mockImplementation(
      () =>
        ({
          apps: {
            getInstallation: jest.fn(async () => {
              throw new Error('get installation failed');
            }),
            listReposAccessibleToInstallation: jest.fn(),
          },
        }) as never
    );

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${RAW_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/?error=installation_failed');
    expect(mockedCaptureException).toHaveBeenCalled();
    const serializedException = JSON.stringify(mockedCaptureException.mock.calls);
    // The raw state is a bearer token and must never reach Sentry.
    expect(serializedException).not.toContain(RAW_TOKEN);
    // Safe diagnostics survive: state class, reason, and the callback ids.
    expect(serializedException).toContain('install_token');
    expect(serializedException).toContain('callback_flow_error');
    expect(serializedException).toContain(INSTALLATION_ID);
  });

  test('missing-installation diagnostic does not include the raw state token or params', async () => {
    const RAW_TOKEN = `missing-installation-${Date.now()}`;
    mockConsumedInstallState({
      token: RAW_TOKEN,
      kilo_user_id: USER_ID,
      owner_type: 'user',
      owner_id: USER_ID,
      github_app_type: 'standard',
      return_to: null,
      expires_at: new Date(Date.now() + 300_000).toISOString(),
      consumed_at: null,
      created_at: new Date().toISOString(),
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?setup_action=install&state=${RAW_TOKEN}`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, '/integrations/github?error=missing_installation_id');
    expect(mockedCaptureMessage).toHaveBeenCalled();
    const serializedMessage = JSON.stringify(mockedCaptureMessage.mock.calls);
    // The raw state is a bearer token and must never reach Sentry.
    expect(serializedMessage).not.toContain(RAW_TOKEN);
    // Safe diagnostics survive: state class, reason, and the setup action.
    expect(serializedMessage).toContain('install_token');
    expect(serializedMessage).toContain('missing_installation_id');
    expect(serializedMessage).toContain('setupAction');
  });
});

describe('GET /api/integrations/github/callback app shell flow', () => {
  const stateModule = jest.requireActual<typeof InstallStateModule>(
    '@/lib/integrations/github/install-state'
  );

  async function createShellUser(): Promise<string> {
    const id = `oauth/callback-shell-${randomUUID()}`;
    await db.insert(kilocode_users).values({
      id,
      google_user_email: `callback-shell-${randomUUID()}@example.com`,
      google_user_name: 'Test Shell User',
      google_user_image_url: '',
      stripe_customer_id: 'cus_test_callback_shell',
    });
    return id;
  }

  function shellRequest(pathWithQuery: string, cookie?: string) {
    return new NextRequest(`http://localhost:3000${pathWithQuery}`, {
      headers: cookie ? { cookie } : undefined,
    });
  }

  function callbackPath(token: string, action: string) {
    return `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=${action}&state=${token}`;
  }

  async function deleteShellState(token: string) {
    await db.delete(github_install_states).where(eq(github_install_states.token, token));
  }

  beforeEach(() => {
    jest.clearAllMocks();
    // The in-app browser has no web session: identity can only come from the
    // install state plus the shell's per-attempt binding cookie.
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(failureResult('unauthenticated'), { status: 401 }),
    });
    mockedConsumeInstallState.mockImplementation(stateModule.consumeInstallState);
  });

  test('a leaked install-state URL alone does not complete an install', async () => {
    const userId = await createShellUser();
    const token = await stateModule.createInstallState({
      kiloUserId: userId,
      ownerType: 'user',
      ownerId: userId,
      githubAppType: 'standard',
      returnTo: '/app-shell/github-app',
      flow: 'shell',
    });
    try {
      const { GET } = await import('./route');
      const response = await GET(shellRequest(callbackPath(token, 'delete')));

      expectRedirectLocation(response, '/');
      // The state survives, so the browser that started the flow can finish it.
      await expect(stateModule.checkInstallState(token, userId)).resolves.toEqual({
        status: 'valid',
        ownerType: 'user',
        ownerId: userId,
      });
    } finally {
      await deleteShellState(token);
      await db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
    }
  });

  test('a flow cookie minted for another state does not identify the caller', async () => {
    const userId = await createShellUser();
    const token = await stateModule.createInstallState({
      kiloUserId: userId,
      ownerType: 'user',
      ownerId: userId,
      githubAppType: 'standard',
      returnTo: '/app-shell/github-app',
      flow: 'shell',
    });
    try {
      const cookie = `kilo_app_shell_flow=${await createAppShellFlowToken({
        session: bindAppShellSession(userId, null),
        state: 'a-different-attempt-token',
      })}`;
      const { GET } = await import('./route');
      const response = await GET(shellRequest(callbackPath(token, 'delete'), cookie));

      // The cookie says this browser is in the app, so it stays there.
      expectRedirectLocation(response, '/app-shell/expired');
    } finally {
      await deleteShellState(token);
      await db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
    }
  });

  test('a matched flow cookie with an expired install state lands on the shell terminal page', async () => {
    const userId = await createShellUser();
    const token = await stateModule.createInstallState({
      kiloUserId: userId,
      ownerType: 'user',
      ownerId: userId,
      githubAppType: 'standard',
      returnTo: '/app-shell/github-app',
      flow: 'shell',
    });
    const cookie = `kilo_app_shell_flow=${await createAppShellFlowToken({
      session: bindAppShellSession(userId, null),
      state: token,
    })}`;
    await deleteShellState(token);
    try {
      const { GET } = await import('./route');
      const response = await GET(shellRequest(callbackPath(token, 'delete'), cookie));

      expectRedirectLocation(response, '/app-shell/expired');
    } finally {
      await db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
    }
  });

  test('a shell install state naming a blocked account ends in the shell', async () => {
    const userId = await createShellUser();
    const token = await stateModule.createInstallState({
      kiloUserId: userId,
      ownerType: 'user',
      ownerId: userId,
      githubAppType: 'standard',
      returnTo: '/app-shell/github-app',
      flow: 'shell',
    });
    await db
      .update(kilocode_users)
      .set({ blocked_at: new Date().toISOString(), blocked_reason: 'abuse' })
      .where(eq(kilocode_users.id, userId));
    try {
      const cookie = `kilo_app_shell_flow=${await createAppShellFlowToken({
        session: bindAppShellSession(userId, null),
        state: token,
      })}`;
      const { GET } = await import('./route');
      const response = await GET(shellRequest(callbackPath(token, 'delete'), cookie));

      expectRedirectLocation(response, '/app-shell/account-unavailable');
    } finally {
      await deleteShellState(token);
      await db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
    }
  });

  test('the matching flow cookie completes the install and consumes the state', async () => {
    const userId = await createShellUser();
    const token = await stateModule.createInstallState({
      kiloUserId: userId,
      ownerType: 'user',
      ownerId: userId,
      githubAppType: 'standard',
      returnTo: '/app-shell/github-app',
      flow: 'shell',
    });
    try {
      const cookie = `kilo_app_shell_flow=${await createAppShellFlowToken({
        session: bindAppShellSession(userId, null),
        state: token,
      })}`;
      const { GET } = await import('./route');
      const response = await GET(shellRequest(callbackPath(token, 'delete'), cookie));

      expectRedirectLocation(response, '/app-shell/github-app?github_action=delete');
      const [state] = await db
        .select({ consumedAt: github_install_states.consumed_at })
        .from(github_install_states)
        .where(eq(github_install_states.token, token));
      expect(state.consumedAt).not.toBeNull();
    } finally {
      await deleteShellState(token);
      await db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
    }
  });

  test('a web login cannot substitute for the original live UTS shell session', async () => {
    const user = await insertTestUser();
    const token = await stateModule.createInstallState({
      kiloUserId: user.id,
      ownerType: 'user',
      ownerId: user.id,
      githubAppType: 'standard',
      returnTo: '/app-shell/github-app',
      flow: 'shell',
    });
    const originalSession = 'original-browser-session';
    const cookie = `kilo_app_shell_flow=${await createAppShellFlowToken({
      session: bindAppShellSession(user.id, user.web_session_pepper, originalSession),
      state: token,
    })}`;
    try {
      mockedGetUserFromAuth.mockResolvedValue({ user, authFailedResponse: null });
      const mockScoped = jest.mocked(readScopedUtsBrowserSession);
      mockScoped.mockResolvedValue(null);
      const { GET } = jest.requireActual<typeof CallbackRoute>('./route');
      const path = callbackPath(token, 'delete');
      for (const cookies of [undefined, cookie]) {
        const response = await GET(shellRequest(path, cookies));
        expectRedirectLocation(response, '/app-shell/expired');
        await expect(stateModule.checkInstallState(token, user.id)).resolves.toEqual({
          status: 'valid',
          ownerType: 'user',
          ownerId: user.id,
        });
      }
      mockScoped.mockResolvedValue({
        status: 'active',
        user,
        userId: user.id,
        sessionId: originalSession,
      });
      const accepted = await GET(shellRequest(path, cookie));
      expectRedirectLocation(accepted, '/app-shell/github-app?github_action=delete');
    } finally {
      await deleteShellState(token);
      await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
    }
  });

  test('a flow cookie minted before the web-session pepper rotated lands on the shell terminal page', async () => {
    const userId = await createShellUser();
    const token = await stateModule.createInstallState({
      kiloUserId: userId,
      ownerType: 'user',
      ownerId: userId,
      githubAppType: 'standard',
      returnTo: '/app-shell/github-app',
      flow: 'shell',
    });
    const cookie = `kilo_app_shell_flow=${await createAppShellFlowToken({
      session: bindAppShellSession(userId, null),
      state: token,
    })}`;
    await db
      .update(kilocode_users)
      .set({ web_session_pepper: randomUUID() })
      .where(eq(kilocode_users.id, userId));
    try {
      const { GET } = await import('./route');
      const response = await GET(shellRequest(callbackPath(token, 'delete'), cookie));

      expectRedirectLocation(response, '/app-shell/expired');
    } finally {
      await deleteShellState(token);
      await db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
    }
  });

  test('refuses a legacy pepper-only shell session for an organization that requires SSO', async () => {
    const userId = await createShellUser();
    const orgId = `org-shell-sso-${randomUUID()}`;
    const token = await stateModule.createInstallState({
      kiloUserId: userId,
      ownerType: 'org',
      ownerId: orgId,
      githubAppType: 'standard',
      returnTo: '/app-shell/github-app',
      flow: 'shell',
    });
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );
    const cookie = `kilo_app_shell_flow=${await createAppShellFlowToken({
      session: bindAppShellSession(userId, null),
      state: token,
    })}`;
    try {
      const { GET } = await import('./route');
      const response = await GET(shellRequest(callbackPath(token, 'install'), cookie));

      expectRedirectLocation(response, '/app-shell/github-app?error=sso_required');
      expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, orgId);
      expect(mockedCreateAppAuth).not.toHaveBeenCalled();
      expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
      expect(mockedCaptureException).not.toHaveBeenCalled();
    } finally {
      await deleteShellState(token);
      await db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
    }
  });

  test('forwards verified UTS browser SSO provenance for an app-shell org install', async () => {
    const user = await insertTestUser();
    const orgId = `ORG-SHELL-UTS-${randomUUID()}`;
    const token = await stateModule.createInstallState({
      kiloUserId: user.id,
      ownerType: 'org',
      ownerId: orgId,
      githubAppType: 'standard',
      returnTo: '/app-shell/github-app',
      flow: 'shell',
    });
    const sessionId = `uts-shell-${randomUUID()}`;
    const mockScoped = jest.mocked(readScopedUtsBrowserSession);
    mockScoped.mockResolvedValue({
      status: 'active',
      user,
      userId: user.id,
      sessionId,
      ssoSourceOrganizationId: 'source-org-1',
      browserSessionSsoOrganization: 'workos-org-1',
    });
    mockAssertOrganizationSso.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );
    const cookie = `kilo_app_shell_flow=${await createAppShellFlowToken({
      session: bindAppShellSession(user.id, user.web_session_pepper, sessionId),
      state: token,
    })}`;
    try {
      const { GET } = await import('./route');
      const response = await GET(shellRequest(callbackPath(token, 'install'), cookie));

      expectRedirectLocation(response, '/app-shell/github-app?error=sso_required');
      expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
        {
          browserSso: {
            ssoOrganizationId: 'source-org-1',
            workosOrganizationId: 'workos-org-1',
          },
        },
        orgId.toLowerCase()
      );
      expect(mockedCreateAppAuth).not.toHaveBeenCalled();
      expect(mockedConnectVerifiedGitHubInstallation).not.toHaveBeenCalled();
      expect(mockedCaptureException).not.toHaveBeenCalled();
    } finally {
      mockScoped.mockResolvedValue(null);
      await deleteShellState(token);
      await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
    }
  });
});
