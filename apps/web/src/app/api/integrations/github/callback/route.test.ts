import { beforeEach, describe, expect, test } from '@jest/globals';
import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import { NextRequest, NextResponse } from 'next/server';
import { getUserFromAuth, readScopedUtsBrowserSession } from '@kilocode/web-shared/lib/user/server';
import { consumeGitHubBotConsent, verifyGitHubBotLinkState } from '@/lib/bot/github-link-state';
import { exchangeGitHubOAuthCode } from '@/lib/integrations/platforms/github/adapter';
import { linkKiloUser } from '@/lib/bot-identity';
import type { PlatformBot } from '@/lib/bot';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import { consumeInstallState } from '@/lib/integrations/github/install-state';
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
  organizations,
  platform_integrations,
  type GitHubInstallState,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { and, eq } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import type { Owner } from '@/lib/integrations/core/types';
import type * as PlatformIntegrationsModule from '@/lib/integrations/db/platform-integrations';
import {
  findGitHubBotLinkIntegrations,
  findIntegrationByInstallationId,
  findIntegrationByInstallationIdForOwner,
  upsertPlatformIntegrationForOwner,
} from '@/lib/integrations/db/platform-integrations';
import { isOrganizationMember } from '@kilocode/worker-utils/account-access';
import { verifyGitHubInstallationAuthorization } from '@/lib/integrations/github/installation-authorization';
import { captureException, captureMessage } from '@sentry/nextjs';
import type { StateAdapter } from 'chat';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { assertUserAdministersInstallation } from '@/lib/integrations/platforms/github/app-selector';
import {
  GITHUB_INSTALLATION_ADMINISTRATION_LISTING,
  GitHubListingBudgetExceededError,
} from '@/lib/integrations/platforms/github/listing-budget';

const mockState = { kind: 'state' } as unknown as StateAdapter;

/** The digest `createInstallState` stores as the row key. */
function stateKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

jest.mock('@kilocode/web-shared/lib/user/server');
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
  assertUserAdministersInstallation: jest.fn(async () => true),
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
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  createPendingIntegration: jest.fn(),
  findGitHubBotLinkIntegrations: jest.fn(),
  findIntegrationByInstallationId: jest.fn(),
  findIntegrationByInstallationIdForOwner: jest.fn(),
  upsertPlatformIntegrationForOwner: jest.fn(async () => ({ ok: true })),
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
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
jest.mock('@/lib/integrations/github/install-state', () => ({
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
const mockedUpsertPlatformIntegrationForOwner = jest.mocked(upsertPlatformIntegrationForOwner);
const mockedIsOrganizationMember = jest.mocked(isOrganizationMember);
const mockedConsumeInstallState = jest.mocked(consumeInstallState);
const mockedVerifyGitHubInstallationAuthorization = jest.mocked(
  verifyGitHubInstallationAuthorization
);
const mockedCaptureException = jest.mocked(captureException);
const mockedCaptureMessage = jest.mocked(captureMessage);
const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedAssertUserAdministersInstallation = jest.mocked(assertUserAdministersInstallation);
const mockedObserveGitHubInstallationLifecycle = jest.mocked(observeGitHubInstallationLifecycle);
const mockedConnectVerifiedGitHubInstallation = jest.mocked(connectVerifiedGitHubInstallation);
const mockedBindGitHubIntegrationToCanonicalInstallation = jest.mocked(
  bindGitHubIntegrationToCanonicalInstallation
);

function mockConsumedInstallState(state: GitHubInstallState) {
  mockedConsumeInstallState.mockResolvedValue({ status: 'success', state });
}

const USER_ID = 'oauth/test-callback-alice';
const OTHER_USER_ID = 'test-callback-bob';
const GITHUB_USER_ID = '12345';
const INSTALLATION_ID = '98765';
const INSTALL_STATE_TOKEN = 'valid-database-token-for-callback-tests';

beforeEach(() => {
  let writtenOwner: Owner = { type: 'user', id: USER_ID };
  mockedConsumeInstallState.mockReset();
  mockedConsumeInstallState.mockResolvedValue({ status: 'unusable', reason: 'not_found' });
  mockedUpsertPlatformIntegrationForOwner.mockImplementation(async owner => {
    writtenOwner = owner;
    return { ok: true };
  });
  mockedFindIntegrationByInstallationId.mockImplementation(
    async () =>
      ({
        id: '00000000-0000-4000-8000-000000000099',
        owned_by_user_id: writtenOwner.type === 'user' ? writtenOwner.id : null,
        owned_by_organization_id: writtenOwner.type === 'org' ? writtenOwner.id : null,
        github_app_type: 'standard',
      }) as never
  );
  mockedFindGitHubBotLinkIntegrations.mockImplementation(
    async () =>
      [
        {
          id: '00000000-0000-4000-8000-000000000099',
          owned_by_user_id: writtenOwner.type === 'user' ? writtenOwner.id : null,
          owned_by_organization_id: writtenOwner.type === 'org' ? writtenOwner.id : null,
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
  mockedAssertUserAdministersInstallation.mockResolvedValue(true);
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
    process.env.GITHUB_CONNECTION_MANAGEMENT_ENABLED = 'false';
    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = '';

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

  test('links the OAuth-verified GitHub user per installation', async () => {
    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/github/callback?code=abc&state=signed') as never
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toContain('GitHub account octocat has been linked');
    expect(mockedExchangeGitHubOAuthCode).toHaveBeenCalledWith('abc', 'standard');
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

  test('rejects a legacy no-ID state now that enrollment is unconditional', async () => {
    mockedVerifyGitHubBotLinkState.mockResolvedValue({
      userId: USER_ID,
      installationId: INSTALLATION_ID,
      callbackPath: '/github/link',
    });
    const { GET } = await import('./route');
    const response = await GET(
      makeRequest('/api/integrations/github/callback?code=abc&state=signed') as never
    );
    expect(response.status).toBe(400);
    expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
  });

  test('rejects a no-ID state after connection management is enabled', async () => {
    process.env.GITHUB_CONNECTION_MANAGEMENT_ENABLED = 'true';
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

  test('rejects a no-ID state after shared-installation admission is enabled', async () => {
    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS =
      '00000000-0000-4000-8000-000000000001';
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
    expect(mockedExchangeGitHubOAuthCode).toHaveBeenCalledWith('abc', 'lite');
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
    expect(mockedUpsertPlatformIntegrationForOwner).toHaveBeenCalledWith(
      { type: 'user', id: USER_ID },
      expect.objectContaining({
        platform: 'github',
        integrationType: 'app',
        platformInstallationId: INSTALLATION_ID,
        platformAccountLogin: 'securexg',
      }),
      expect.anything()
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
    expect(mockedUpsertPlatformIntegrationForOwner).toHaveBeenCalledWith(
      { type: 'user', id: USER_ID },
      expect.objectContaining({
        platform: 'github',
        integrationType: 'app',
        platformInstallationId: INSTALLATION_ID,
      }),
      expect.anything()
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
    expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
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
    expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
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
    expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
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
      });
      mockedConsumeInstallState.mockImplementation(stateModule.consumeInstallState);
      const { GET } = await import('./route');
      const callbackPath = `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${token}&code=test-code`;
      const rejected = await GET(makeRequest(callbackPath));
      expectRedirectLocation(rejected, '/github-app?error=install_state_user_mismatch&fromApp=1');
      const [state] = await db
        .select({ consumedAt: github_install_states.consumed_at })
        .from(github_install_states)
        .where(eq(github_install_states.token, stateKey(token)));
      expect(state).toEqual({ consumedAt: null });
      expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
      expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
      expect(mockedOctokit).not.toHaveBeenCalled();

      mockedGetUserFromAuth.mockResolvedValue({
        user: { id: initiatorId, google_user_email: 'test@example.com', google_user_name: 'Test' },
        authFailedResponse: null,
      } as never);
      const accepted = await GET(makeRequest(callbackPath));
      expectRedirectLocation(accepted, '/github-app?fromApp=1&github_install=success');
      expect(mockedUpsertPlatformIntegrationForOwner).toHaveBeenCalledTimes(1);
      expect(mockedUpsertPlatformIntegrationForOwner).toHaveBeenCalledWith(
        { type: 'user', id: initiatorId },
        expect.anything(),
        expect.anything()
      );
      const replayed = await GET(makeRequest(callbackPath));
      expectRedirectLocation(replayed, '/github-app?error=install_state_invalid');
      expect(mockedUpsertPlatformIntegrationForOwner).toHaveBeenCalledTimes(1);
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
    expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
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
      expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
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
    expect(mockedUpsertPlatformIntegrationForOwner).toHaveBeenCalledWith(
      { type: 'org', id: 'org-db-owner' },
      expect.objectContaining({ platform: 'github' }),
      expect.anything()
    );
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      'org-db-owner',
      ['owner', 'admin']
    );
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
    expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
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
    expect(mockedUpsertPlatformIntegrationForOwner).toHaveBeenCalled();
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
    expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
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
    mockedUpsertPlatformIntegrationForOwner.mockResolvedValue({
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
    expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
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
    expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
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
    mockedUpsertPlatformIntegrationForOwner.mockResolvedValue({ ok: true });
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
    expect(mockedUpsertPlatformIntegrationForOwner).toHaveBeenCalled();
  });

  test('app-initiated user success omits organizationId', async () => {
    mockedUpsertPlatformIntegrationForOwner.mockResolvedValue({ ok: true });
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
      expect.objectContaining({ installationId: INSTALLATION_ID, state: 'active' }),
      expect.anything()
    );
    expect(mockedBindGitHubIntegrationToCanonicalInstallation).toHaveBeenCalledWith(
      {
        integrationId: '00000000-0000-4000-8000-000000000099',
        installationId: INSTALLATION_ID,
        appType: 'standard',
      },
      expect.anything()
    );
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

  test('does not block a management-enabled install when a shared tenant already owns the installation', async () => {
    process.env.GITHUB_CONNECTION_MANAGEMENT_ENABLED = 'true';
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
      // The verified writer already admitted this association (including
      // sharing admission), so the legacy competing-tenant guard must not
      // run and report the connection as already claimed.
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
    } finally {
      await db.delete(platform_integrations).where(eq(platform_integrations.id, competitor.id));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, competitorId));
    }
  });

  test('refuses the legacy bind when a competitor of the other owner type owns the installation', async () => {
    process.env.GITHUB_CONNECTION_MANAGEMENT_ENABLED = 'false';
    const organizationRows = await db
      .insert(organizations)
      .values({ name: `Callback guard org ${randomUUID()}` })
      .returning();
    const organization = organizationRows[0];
    if (!organization) throw new Error('Expected the competing organization');
    const inserted = await db
      .insert(platform_integrations)
      .values({
        owned_by_organization_id: organization.id,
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
      mockedUpsertPlatformIntegrationForOwner.mockResolvedValue({ ok: true });

      const { GET } = await import('./route');
      const response = await GET(
        makeRequest(
          `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${DB_TOKEN}&code=abc`
        ) as never
      );

      expect(response.status).toBe(307);
      expectRedirectLocation(response, '/github-app?error=installation_already_claimed');
      expect(mockedBindGitHubIntegrationToCanonicalInstallation).not.toHaveBeenCalled();
      // The guard runs before the write, so nothing was committed for the
      // caller either.
      await expect(
        db
          .select()
          .from(platform_integrations)
          .where(
            and(
              eq(platform_integrations.owned_by_user_id, USER_ID),
              eq(platform_integrations.platform_installation_id, INSTALLATION_ID)
            )
          )
      ).resolves.toHaveLength(0);
    } finally {
      await db.delete(platform_integrations).where(eq(platform_integrations.id, competitor.id));
      await db.delete(organizations).where(eq(organizations.id, organization.id));
    }
  });

  test('rolls back the legacy write when the canonical bind fails', async () => {
    process.env.GITHUB_CONNECTION_MANAGEMENT_ENABLED = 'false';
    const actualPlatformIntegrations = jest.requireActual<typeof PlatformIntegrationsModule>(
      '@/lib/integrations/db/platform-integrations'
    );
    mockedUpsertPlatformIntegrationForOwner.mockImplementation(
      actualPlatformIntegrations.upsertPlatformIntegrationForOwner
    );
    mockedBindGitHubIntegrationToCanonicalInstallation.mockRejectedValueOnce(
      new Error('bind failed')
    );

    const legacyOwnerId = `oauth/cb-legacy-bind-${randomUUID()}`;
    await db.insert(kilocode_users).values({
      id: legacyOwnerId,
      google_user_email: `cb-legacy-bind-${randomUUID()}@example.com`,
      google_user_name: 'Legacy Bind Owner',
      google_user_image_url: '',
      stripe_customer_id: 'cus_cb_legacy_bind',
    });

    try {
      mockedGetUserFromAuth.mockResolvedValue({
        user: {
          id: legacyOwnerId,
          google_user_email: 'cb-legacy-bind@example.com',
          google_user_name: 'Legacy Bind Owner',
        },
        authFailedResponse: null,
      } as never);
      mockConsumedInstallState({
        token: DB_TOKEN,
        kilo_user_id: legacyOwnerId,
        owner_type: 'user',
        owner_id: legacyOwnerId,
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
      // The failed bind surfaces through the callback's generic error path...
      expect(response.status).toBe(307);
      expectRedirectLocation(response, '/?error=installation_failed');
      expect(mockedBindGitHubIntegrationToCanonicalInstallation).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything()
      );

      // The write ran inside the caller's transaction (not its own), which is
      // what makes the rollback below possible.
      expect(mockedUpsertPlatformIntegrationForOwner).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ platformInstallationId: INSTALLATION_ID }),
        expect.anything()
      );

      // The write and the bind share one transaction, so the failed bind
      // leaves no committed active-but-unbound association behind.
      await expect(
        db
          .select()
          .from(platform_integrations)
          .where(
            and(
              eq(platform_integrations.owned_by_user_id, legacyOwnerId),
              eq(platform_integrations.platform_installation_id, INSTALLATION_ID)
            )
          )
      ).resolves.toHaveLength(0);
    } finally {
      mockedUpsertPlatformIntegrationForOwner.mockImplementation(async () => ({ ok: true }));
      await db
        .delete(platform_integrations)
        .where(eq(platform_integrations.owned_by_user_id, legacyOwnerId));
      await db.delete(kilocode_users).where(eq(kilocode_users.id, legacyOwnerId));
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
    expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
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
    // Most tests in this describe exercise the legacy access-list admin
    // check; the connection-management-enabled test below opts back in
    // explicitly so it does not leak into the tests that follow it.
    process.env.GITHUB_CONNECTION_MANAGEMENT_ENABLED = 'false';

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
    mockedUpsertPlatformIntegrationForOwner.mockResolvedValue({ ok: true });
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
    expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
    expect(mockedExchangeGitHubOAuthCode).not.toHaveBeenCalled();
    expect(mockedVerifyGitHubInstallationAuthorization).not.toHaveBeenCalled();
    expect(mockedCreateAppAuth).not.toHaveBeenCalled();
  });

  test('completes an install when code is present and user is admin', async () => {
    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${INSTALL_STATE_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, `/integrations/github?success=installed`);
    expect(mockedExchangeGitHubOAuthCode).toHaveBeenCalledWith('abc', 'standard');
    expect(mockedAssertUserAdministersInstallation).toHaveBeenCalledWith({
      accessToken: 'ghu_test-token',
      installationId: INSTALLATION_ID,
    });
    expect(mockedUpsertPlatformIntegrationForOwner).toHaveBeenCalled();
    // Even on the legacy access-list admin check path, the OAuth code
    // exchange resolved a real GitHub identity — it must still be recorded
    // as authorization provenance rather than left null.
    expect(mockedUpsertPlatformIntegrationForOwner).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        kiloUserId: USER_ID,
        githubUserId: GITHUB_USER_ID,
      }),
      expect.anything()
    );
  });

  test('routes a management-enabled install through the verified writer with both identities', async () => {
    process.env.GITHUB_CONNECTION_MANAGEMENT_ENABLED = 'true';
    mockedConnectVerifiedGitHubInstallation.mockResolvedValue({
      ok: true,
      integrationId: '00000000-0000-4000-8000-0000000000aa',
    });

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${INSTALL_STATE_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expect(mockedVerifyGitHubInstallationAuthorization).toHaveBeenCalled();
    expect(mockedAssertUserAdministersInstallation).not.toHaveBeenCalled();
    expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
    expect(mockedConnectVerifiedGitHubInstallation).toHaveBeenCalledWith(
      { type: 'user', id: USER_ID },
      expect.objectContaining({
        kiloUserId: USER_ID,
        githubUserId: GITHUB_USER_ID,
      })
    );
  });

  test('redirects with installation_unavailable when the installation itself refuses completion', async () => {
    process.env.GITHUB_CONNECTION_MANAGEMENT_ENABLED = 'true';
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
    expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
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
    expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
  });

  test('rejects an install when admin check returns false', async () => {
    mockedAssertUserAdministersInstallation.mockResolvedValue(false);

    const { GET } = await import('./route');
    const response = await GET(
      makeRequest(
        `/api/integrations/github/callback?installation_id=${INSTALLATION_ID}&setup_action=install&state=${INSTALL_STATE_TOKEN}&code=abc`
      ) as never
    );

    expect(response.status).toBe(307);
    expectRedirectLocation(response, `/integrations/github?error=not_installation_admin`);
    expect(mockedExchangeGitHubOAuthCode).toHaveBeenCalled();
    expect(mockedAssertUserAdministersInstallation).toHaveBeenCalled();
    expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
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
    expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
    expect(mockedCreateAppAuth).not.toHaveBeenCalled();
  });

  test('reports the administration listing outcome at the page bound', async () => {
    mockedAssertUserAdministersInstallation.mockRejectedValue(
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
    expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
    expect(mockedCreateAppAuth).not.toHaveBeenCalled();
  });

  test('reports the authorization listing outcome at the page bound', async () => {
    process.env.GITHUB_CONNECTION_MANAGEMENT_ENABLED = 'true';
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
    expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
    process.env.GITHUB_CONNECTION_MANAGEMENT_ENABLED = 'false';
  });

  test('rejects a membership read at the bound as a non-admin install', async () => {
    process.env.GITHUB_CONNECTION_MANAGEMENT_ENABLED = 'true';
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
    expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
    process.env.GITHUB_CONNECTION_MANAGEMENT_ENABLED = 'false';
  });

  test('redirects with installation_already_claimed when upsert detects cross-owner claim', async () => {
    mockedUpsertPlatformIntegrationForOwner.mockResolvedValue({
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
    mockedUpsertPlatformIntegrationForOwner.mockResolvedValue({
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
    mockedAssertUserAdministersInstallation.mockResolvedValue(false);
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
      expect(mockedUpsertPlatformIntegrationForOwner).not.toHaveBeenCalled();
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
    mockedUpsertPlatformIntegrationForOwner.mockResolvedValue({ ok: true });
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
    await db
      .delete(github_install_states)
      .where(eq(github_install_states.token, stateKey(token)));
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
        .where(eq(github_install_states.token, stateKey(token)));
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
});
