import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users, platform_integrations } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { verifyOAuthState, createOAuthState } from '@/lib/integrations/oauth-state';
import type { PlatformBot } from '@/lib/bot';
import {
  exchangeLinearOAuthCode,
  fetchLinearOAuthIdentity,
  getConflictingLinearInstallation,
  LINEAR_RETIRE_CLEANUP_TIMEOUT_MS,
  LinearWorkspaceAlreadyConnectedError,
  retirePreviousLinearWorkspace,
  revokeLinearToken,
  upsertLinearInstallation,
} from '@/lib/integrations/linear-service';
import { linkKiloUser, unlinkTeamKiloUsers } from '@/lib/bot-identity';
import {
  clearLinearBotLinkCookie,
  consumeLinearBotLinkState,
  verifyLinearBotLinkCookie,
  verifyLinearBotLinkState,
} from '@/lib/bot/linear-link-state';
import {
  canKiloUserAccessPlatformIntegration,
  getPlatformIntegrationById,
} from '@/lib/bot/platform-helpers';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { deleteLinearAdapterInstallation } from '@/lib/integrations/linear-installation-cleanup';
import { createSignedToken } from '@/lib/signed-token';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';
import { TRPCError } from '@trpc/server';
import { captureException } from '@sentry/nextjs';
import {
  admitsSsoPolicy,
  browserSsoProof,
  interactiveSsoProof,
  type EffectiveOrganizationSsoPolicy,
} from '@kilocode/app-shared/organizations/sso-policy';
import type { InteractiveOrganizationSsoContext } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';

const mockIsEnabledForBot = jest.fn();
const mockConsumeProviderOAuthAttempt = jest.fn(async (_input: unknown) => true);
const mockCancelProviderOAuthAttempt = jest.fn(async (_input: unknown) => true);
let mockSsoPolicy: EffectiveOrganizationSsoPolicy | 'error' = {
  status: 'not_required',
  organizationId: 'org_1',
};
const mockAssertOrganizationSso = jest.fn(
  async (ctx: InteractiveOrganizationSsoContext, organizationId: string) => {
    if (mockSsoPolicy === 'error') {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      });
    }
    const policy = mockSsoPolicy;
    const utsSso = ctx.utsInteractiveSso;
    let admitted: boolean;
    if (ctx.userBearerFamily !== 'uts' || utsSso === undefined) {
      if (ctx.browserSso === undefined) return;
      admitted = admitsSsoPolicy(
        policy,
        browserSsoProof({
          kiloSourceOrganizationId: ctx.browserSso.ssoOrganizationId,
          workosOrganizationId: ctx.browserSso.workosOrganizationId,
        })
      );
    } else {
      admitted = admitsSsoPolicy(
        policy,
        interactiveSsoProof({
          amr: utsSso.amr,
          tokenOrganizationId: ctx.signedOrganizationId,
          ...(utsSso.ssoOrganizationId !== undefined && {
            workosOrganizationId: utsSso.ssoOrganizationId,
          }),
        })
      );
    }
    if (!admitted) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: `This organization requires SSO sign-in (${organizationId})`,
      });
    }
  }
);

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: (ctx: InteractiveOrganizationSsoContext, organizationId: string) =>
    mockAssertOrganizationSso(ctx, organizationId),
}));
jest.mock('@/lib/bot', () => {
  const locks = new Map<string, { threadId: string; token: string; expiresAt: number }>();
  let nextToken = 0;
  const state = {
    acquireLock: async (threadId: string, ttlMs: number) => {
      const existing = locks.get(threadId);
      if (existing && existing.expiresAt > Date.now()) return null;
      const lock = { threadId, token: `lock-${++nextToken}`, expiresAt: Date.now() + ttlMs };
      locks.set(threadId, lock);
      return lock;
    },
    extendLock: async (
      lock: { threadId: string; token: string; expiresAt: number },
      ttlMs: number
    ) => {
      const existing = locks.get(lock.threadId);
      if (!existing || existing.token !== lock.token || existing.expiresAt <= Date.now()) {
        return false;
      }
      existing.expiresAt = Date.now() + ttlMs;
      return true;
    },
    releaseLock: async (lock: { threadId: string; token: string }) => {
      const existing = locks.get(lock.threadId);
      if (existing && existing.token === lock.token) locks.delete(lock.threadId);
    },
    get: async () => null,
    set: async () => undefined,
    delete: async () => undefined,
  };
  const bot = {
    initialize: jest.fn(async () => undefined),
    getAdapter: jest.fn(),
    getState: jest.fn(() => state),
  };
  return { getBot: async () => bot, bot };
});
jest.mock('@/lib/integrations/linear-service', () => {
  const actual = jest.requireActual('@/lib/integrations/linear-service');
  return {
    ...actual,
    upsertLinearInstallation: jest.fn(),
    exchangeLinearOAuthCode: jest.fn(),
    fetchLinearOAuthIdentity: jest.fn(),
    getConflictingLinearInstallation: jest.fn(),
    retirePreviousLinearWorkspace: jest.fn(),
    revokeLinearToken: jest.fn(async () => true),
  };
});
jest.mock('@/lib/integrations/provider-oauth-attempts', () => ({
  consumeProviderOAuthAttempt: (input: unknown) => mockConsumeProviderOAuthAttempt(input),
  cancelProviderOAuthAttempt: (input: unknown) => mockCancelProviderOAuthAttempt(input),
}));
jest.mock('@/lib/bot-identity', () => ({
  linkKiloUser: jest.fn(async () => undefined),
  unlinkTeamKiloUsers: jest.fn(async () => 0),
}));
jest.mock('@/lib/bot/linear-link-state', () => ({
  verifyLinearBotLinkState: jest.fn(async () => null),
  verifyLinearBotLinkCookie: jest.fn(async () => true),
  consumeLinearBotLinkState: jest.fn(async () => true),
  clearLinearBotLinkCookie: jest.fn(),
}));
jest.mock('@/lib/bot/platform-helpers', () => ({
  getPlatformIntegrationById: jest.fn(),
  canKiloUserAccessPlatformIntegration: jest.fn(),
}));
jest.mock('@/lib/bot/platforms', () => ({
  getBotPlatform: async () => ({ isEnabledForBot: mockIsEnabledForBot }),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/routers/organizations/utils'
  ),
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@/lib/slack-bot/model-allow-list', () => ({
  getDefaultAllowedModel: jest.fn(async () => 'test/default-model'),
}));
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const bot = jest.requireMock<{ bot: PlatformBot<'linear'> }>('@/lib/bot').bot;
const mockedBotGetAdapter = jest.mocked(bot.getAdapter);
const mockedUpsertLinearInstallation = jest.mocked(upsertLinearInstallation);
const mockedUnlinkTeamKiloUsers = jest.mocked(unlinkTeamKiloUsers);
const mockedExchangeLinearOAuthCode = jest.mocked(exchangeLinearOAuthCode);
const mockedFetchLinearOAuthIdentity = jest.mocked(fetchLinearOAuthIdentity);
const mockedGetConflictingLinearInstallation = jest.mocked(getConflictingLinearInstallation);
const mockedRetirePreviousLinearWorkspace = jest.mocked(retirePreviousLinearWorkspace);
const mockedRevokeLinearToken = jest.mocked(revokeLinearToken);
const mockedLinkKiloUser = jest.mocked(linkKiloUser);
const mockedVerifyLinearBotLinkState = jest.mocked(verifyLinearBotLinkState);
const mockedVerifyLinearBotLinkCookie = jest.mocked(verifyLinearBotLinkCookie);
const mockedConsumeLinearBotLinkState = jest.mocked(consumeLinearBotLinkState);
const mockedClearLinearBotLinkCookie = jest.mocked(clearLinearBotLinkCookie);
const mockedGetPlatformIntegrationById = jest.mocked(getPlatformIntegrationById);
const mockedCanKiloUserAccessPlatformIntegration = jest.mocked(
  canKiloUserAccessPlatformIntegration
);

const REQUIRED_SSO_POLICY: EffectiveOrganizationSsoPolicy = {
  status: 'required',
  organizationId: 'org_1',
  source: 'self',
  sourceOrganizationId: 'org_1',
  domains: ['example.com'],
  workosOrganizationId: 'org_workos_1',
};

const USER_ID = '034489e8-19e0-4479-9d69-2edad719e847';
const OTHER_USER_ID = 'c00b91a1-6959-4b04-9ef8-e8d37b340f4a';
const ORGANIZATION_ID = 'org-linear-123';
const PLATFORM_INTEGRATION_ID = 'pi_linear_1';
// Different from the comment author's id, to prove the OAuth-derived id wins.
const COMMENT_AUTHOR_LINEAR_ID = 'linear-user-A';
const OAUTH_VIEWER_LINEAR_ID = 'linear-user-B';
const createProviderState = async (userId = USER_ID, returnTo?: string) =>
  await createOAuthState(`user_${userId}`, userId, returnTo, {
    provider: 'linear',
    purpose: 'provider_install',
  });

function makeRequest(pathWithQuery: string) {
  return new NextRequest(`http://localhost:3000${pathWithQuery}`);
}

function createStateAdapterStub() {
  let nextToken = 0;
  const locks = new Map<string, { threadId: string; token: string; expiresAt: number }>();
  return {
    acquireLock: async (threadId: string, ttlMs: number) => {
      const existing = locks.get(threadId);
      if (existing && existing.expiresAt > Date.now()) return null;
      const lock = { threadId, token: `lock-${++nextToken}`, expiresAt: Date.now() + ttlMs };
      locks.set(threadId, lock);
      return lock;
    },
    extendLock: async (
      lock: { threadId: string; token: string; expiresAt: number },
      ttlMs: number
    ) => {
      const existing = locks.get(lock.threadId);
      if (!existing || existing.token !== lock.token || existing.expiresAt <= Date.now()) {
        return false;
      }
      existing.expiresAt = Date.now() + ttlMs;
      return true;
    },
    releaseLock: async (lock: { threadId: string; token: string }) => {
      const existing = locks.get(lock.threadId);
      if (existing && existing.token === lock.token) locks.delete(lock.threadId);
    },
    get: async () => null,
    set: async () => undefined,
    delete: async () => undefined,
  };
}

function expectRedirectLocation(response: Response, expectedPathWithQuery: string) {
  const location = response.headers.get('location');
  expect(location).toBeTruthy();
  const url = new URL(location ?? '');
  expect(`${url.pathname}${url.search}`).toBe(expectedPathWithQuery);
}

async function callLinearCallback(request: NextRequest) {
  const { GET } = await import('../../[platform]/callback/route');
  return GET(request, { params: Promise.resolve({ platform: 'linear' }) });
}

describe('GET /api/integrations/linear/callback', () => {
  let getInstallation: jest.Mock<Promise<unknown>, [string]>;
  let setInstallation: jest.Mock<Promise<void>, [string, unknown]>;
  let deleteInstallation: jest.Mock<Promise<void>, [string]>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockConsumeProviderOAuthAttempt.mockResolvedValue(true);
    mockCancelProviderOAuthAttempt.mockResolvedValue(true);

    // Install-flow tests must take the install branch, not the bot-link
    // branch — explicitly null out the bot-link state so the dispatcher
    // falls through.
    mockedVerifyLinearBotLinkState.mockResolvedValue(null);
    mockedVerifyLinearBotLinkCookie.mockResolvedValue(true);
    mockedConsumeLinearBotLinkState.mockResolvedValue(true);

    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
    } as never);

    mockedExchangeLinearOAuthCode.mockResolvedValue({
      accessToken: 'lin_app_tok',
      refreshToken: null,
      expiresIn: null,
      scope: null,
    });
    mockedFetchLinearOAuthIdentity.mockResolvedValue({
      viewerId: 'linear-bot-user',
      viewerName: 'Kilo',
      organizationId: ORGANIZATION_ID,
      organizationName: 'Acme Workspace',
    });
    mockedGetConflictingLinearInstallation.mockResolvedValue(null);
    mockedRetirePreviousLinearWorkspace.mockResolvedValue(undefined);
    (bot.getState as jest.Mock).mockReturnValue(createStateAdapterStub());

    getInstallation = jest.fn<Promise<unknown>, [string]>(async () => null);
    setInstallation = jest.fn<Promise<void>, [string, unknown]>(async () => undefined);
    deleteInstallation = jest.fn<Promise<void>, [string]>(async () => undefined);
    mockedBotGetAdapter.mockReturnValue({
      getInstallation,
      setInstallation,
      deleteInstallation,
    } as never);
  });

  test('redirects to sign-in when user is unauthenticated', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: new Response(null, { status: 401 }),
    } as never);

    const response = await callLinearCallback(makeRequest('/api/integrations/linear/callback'));

    expect(response.headers.get('location')).toContain('/users/sign_in');
  });

  test('redirects with the oauth error when Linear returns one', async () => {
    const state = await createProviderState();
    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?error=access_denied&state=${state}`)
    );

    expectRedirectLocation(response, '/integrations/linear?error=access_denied');
    expect(mockCancelProviderOAuthAttempt).toHaveBeenCalledTimes(1);
    expect(mockConsumeProviderOAuthAttempt).not.toHaveBeenCalled();
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedUpsertLinearInstallation).not.toHaveBeenCalled();
  });

  test('redirects oauth errors to returnTo when signed state carries one', async () => {
    const state = await createProviderState(USER_ID, '/claw/new?step=linear');
    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?error=access_denied&state=${state}`)
    );

    expectRedirectLocation(response, '/claw/new?step=linear&error=access_denied');
  });

  test('encodes oauth error values before redirecting', async () => {
    const state = await createProviderState();
    const response = await callLinearCallback(
      makeRequest(
        `/api/integrations/linear/callback?error=${encodeURIComponent(
          'access_denied&success=installed'
        )}&state=${state}`
      )
    );

    expectRedirectLocation(
      response,
      '/integrations/linear?error=access_denied%26success%3Dinstalled'
    );
  });

  test('redirects with missing_code when no code is present', async () => {
    const state = await createProviderState();
    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?state=${state}`)
    );

    expectRedirectLocation(response, '/integrations/linear?error=missing_code');
    expect(mockCancelProviderOAuthAttempt).toHaveBeenCalledTimes(1);
    expect(mockConsumeProviderOAuthAttempt).not.toHaveBeenCalled();
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedUpsertLinearInstallation).not.toHaveBeenCalled();
  });

  test('rejects an invalid state signature', async () => {
    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=forged.sig')
    );

    expectRedirectLocation(response, '/integrations?error=invalid_state');
  });

  test('rejects when the state was signed for a different user', async () => {
    const state = await createProviderState(OTHER_USER_ID);
    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );

    expectRedirectLocation(response, '/integrations?error=unauthorized');
  });

  test('rejects a state minted without the provider-install purpose', async () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date('2026-09-09T12:00:00.000Z'));
      const state = await createOAuthState(`user_${USER_ID}`, USER_ID, undefined, {
        provider: 'linear',
      });
      jest.advanceTimersByTime(30_000);
      mockedUpsertLinearInstallation.mockResolvedValue({
        integration: {} as never,
        previousWorkspace: null,
      });

      const response = await callLinearCallback(
        makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
      );

      expectRedirectLocation(response, '/integrations?error=invalid_state');
      expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
      expect(mockedUpsertLinearInstallation).not.toHaveBeenCalled();
      expect(mockConsumeProviderOAuthAttempt).not.toHaveBeenCalled();
      expect(mockCancelProviderOAuthAttempt).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('rejects a signed state payload without a provider claim', async () => {
    const state = await createSignedToken({
      owner: `user_${USER_ID}`,
      uid: USER_ID,
      purpose: 'provider_install',
    });
    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );
    expectRedirectLocation(response, '/integrations?error=invalid_state');
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedUpsertLinearInstallation).not.toHaveBeenCalled();
    expect(mockConsumeProviderOAuthAttempt).not.toHaveBeenCalled();
    expect(mockCancelProviderOAuthAttempt).not.toHaveBeenCalled();
  });

  test('rejects a state minted for another provider', async () => {
    const state = await createOAuthState(`user_${USER_ID}`, USER_ID, undefined, {
      provider: 'bitbucket',
      purpose: 'provider_install',
    });
    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );
    expectRedirectLocation(response, '/integrations?error=invalid_state');
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedUpsertLinearInstallation).not.toHaveBeenCalled();
    expect(mockConsumeProviderOAuthAttempt).not.toHaveBeenCalled();
    expect(mockCancelProviderOAuthAttempt).not.toHaveBeenCalled();
  });

  test('rejects a provider-install state whose attempt was already consumed', async () => {
    mockConsumeProviderOAuthAttempt.mockResolvedValue(false);
    mockedUpsertLinearInstallation.mockResolvedValue({
      integration: {} as never,
      previousWorkspace: null,
    });
    const state = await createProviderState();
    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );
    expectRedirectLocation(response, '/integrations/linear?error=installation_failed');
    expect(mockConsumeProviderOAuthAttempt).toHaveBeenCalledTimes(1);
    expect(mockedUpsertLinearInstallation).not.toHaveBeenCalled();
  });

  test('rejects a wrong-purpose signed state without provider mutation', async () => {
    const state = await createSignedToken({
      provider: 'linear',
      owner: `user_${USER_ID}`,
      uid: USER_ID,
      purpose: 'other',
    });
    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );
    expectRedirectLocation(response, '/integrations?error=invalid_state');
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedUpsertLinearInstallation).not.toHaveBeenCalled();
    expect(mockConsumeProviderOAuthAttempt).not.toHaveBeenCalled();
    expect(mockCancelProviderOAuthAttempt).not.toHaveBeenCalled();
  });

  test('persists the installation and the integration row', async () => {
    await insertTestUser({ id: USER_ID });
    mockedUpsertLinearInstallation.mockImplementation(
      jest.requireActual<{ upsertLinearInstallation: typeof upsertLinearInstallation }>(
        '@/lib/integrations/linear-service'
      ).upsertLinearInstallation
    );
    try {
      const state = await createProviderState();
      const response = await callLinearCallback(
        makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
      );

      expectRedirectLocation(response, '/integrations/linear?success=installed');
      expect(setInstallation).toHaveBeenCalledWith(ORGANIZATION_ID, {
        accessToken: 'lin_app_tok',
        botUserId: 'linear-bot-user',
        expiresAt: null,
        organizationId: ORGANIZATION_ID,
      });
      const [stored] = await db
        .select()
        .from(platform_integrations)
        .where(eq(platform_integrations.owned_by_user_id, USER_ID));
      expect(stored).toMatchObject({
        platform: PLATFORM.LINEAR,
        platform_installation_id: ORGANIZATION_ID,
        platform_account_login: 'Acme Workspace',
        metadata: expect.objectContaining({ bot_enabled: true, bot_user_id: 'linear-bot-user' }),
      });
    } finally {
      mockedUpsertLinearInstallation.mockReset();
      await db.delete(kilocode_users).where(eq(kilocode_users.id, USER_ID));
    }
  });

  test('redirects successful installs to returnTo when signed state carries one', async () => {
    mockedUpsertLinearInstallation.mockResolvedValue({
      integration: {} as never,
      previousWorkspace: null,
    });
    const state = await createProviderState(USER_ID, '/claw/new?step=linear');
    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );

    expectRedirectLocation(response, '/claw/new?step=linear&success=linear_installed');
  });

  test('inserts returnTo success query before a fragment', async () => {
    mockedUpsertLinearInstallation.mockResolvedValue({
      integration: {} as never,
      previousWorkspace: null,
    });
    const state = await createProviderState(USER_ID, '/claw/new#calendar');
    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );

    const location = response.headers.get('location');
    expect(location).toBeTruthy();
    const url = new URL(location ?? '');
    expect(`${url.pathname}${url.search}${url.hash}`).toBe(
      '/claw/new?success=linear_installed#calendar'
    );
  });

  test('carries the token lifetime and refresh token into the stored installation', async () => {
    mockedExchangeLinearOAuthCode.mockResolvedValue({
      accessToken: 'lin_app_tok',
      refreshToken: 'lin_refresh_tok',
      expiresIn: 3600,
      scope: null,
    });
    mockedUpsertLinearInstallation.mockResolvedValue({
      integration: {} as never,
      previousWorkspace: null,
    });

    const before = Date.now();
    const state = await createProviderState();
    await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );
    const after = Date.now();

    const installation = setInstallation.mock.calls[0]?.[1] as {
      expiresAt: number;
      refreshToken?: string;
    };
    expect(installation.refreshToken).toBe('lin_refresh_tok');
    expect(installation.expiresAt).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(installation.expiresAt).toBeLessThanOrEqual(after + 3_600_000);
  });

  test('leaves the stored installation and identity links untouched when another owner holds the workspace', async () => {
    mockedGetConflictingLinearInstallation.mockResolvedValue({ id: 'pi_other' } as never);

    const state = await createProviderState();
    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );

    expect(setInstallation).not.toHaveBeenCalled();
    expect(deleteInstallation).not.toHaveBeenCalled();
    expect(mockedUnlinkTeamKiloUsers).not.toHaveBeenCalled();
    expect(mockedUpsertLinearInstallation).not.toHaveBeenCalled();
    expectRedirectLocation(response, '/integrations/linear?error=workspace_already_connected');
  });

  test('restores the installation it replaced when the workspace is claimed after the check', async () => {
    const previousInstallation = {
      accessToken: 'prior_tok',
      botUserId: 'linear-bot-user',
      expiresAt: null,
      organizationId: ORGANIZATION_ID,
    };
    getInstallation.mockResolvedValue(previousInstallation);
    mockedUpsertLinearInstallation.mockRejectedValue(
      new LinearWorkspaceAlreadyConnectedError('Acme')
    );

    const state = await createProviderState();
    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );

    expect(setInstallation).toHaveBeenCalledTimes(2);
    expect(setInstallation).toHaveBeenLastCalledWith(ORGANIZATION_ID, previousInstallation);
    expect(deleteInstallation).not.toHaveBeenCalled();
    expect(mockedUnlinkTeamKiloUsers).not.toHaveBeenCalled();
    expectRedirectLocation(response, '/integrations/linear?error=workspace_already_connected');
  });

  test('drops only the installation it created when the workspace is claimed after the check', async () => {
    mockedUpsertLinearInstallation.mockRejectedValue(
      new LinearWorkspaceAlreadyConnectedError('Acme')
    );

    const state = await createProviderState();
    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );

    expect(getInstallation).toHaveBeenCalledWith(ORGANIZATION_ID);
    expect(deleteInstallation).toHaveBeenCalledTimes(1);
    expect(deleteInstallation).toHaveBeenCalledWith(ORGANIZATION_ID);
    expect(mockedUnlinkTeamKiloUsers).not.toHaveBeenCalled();
    expectRedirectLocation(response, '/integrations/linear?error=workspace_already_connected');
  });

  test('puts back the installation it replaced when the integration write fails', async () => {
    await insertTestUser({ id: USER_ID });
    try {
      const previousInstallation = {
        accessToken: 'prior_tok',
        botUserId: 'linear-bot-user',
        expiresAt: null,
        organizationId: ORGANIZATION_ID,
      };
      const storedInstallations = new Map<string, unknown>().set(
        ORGANIZATION_ID,
        previousInstallation
      );
      getInstallation.mockImplementation(async (organizationId: string) => {
        return storedInstallations.get(organizationId) ?? null;
      });
      setInstallation.mockImplementation(async (organizationId: string, installation: unknown) => {
        storedInstallations.set(organizationId, installation);
      });
      deleteInstallation.mockImplementation(async (organizationId: string) => {
        storedInstallations.delete(organizationId);
      });
      mockedUpsertLinearInstallation.mockRejectedValue(new Error('integration write failed'));
      const state = await createProviderState();

      const response = await callLinearCallback(
        makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
      );

      expectRedirectLocation(response, '/integrations/linear?error=installation_failed');
      expect(storedInstallations.get(ORGANIZATION_ID)).toEqual(previousInstallation);
      expect(storedInstallations.size).toBe(1);
      const stored = await db
        .select()
        .from(platform_integrations)
        .where(eq(platform_integrations.owned_by_user_id, USER_ID));
      expect(stored).toHaveLength(0);
      expect(mockedUnlinkTeamKiloUsers).not.toHaveBeenCalled();
    } finally {
      await db.delete(kilocode_users).where(eq(kilocode_users.id, USER_ID));
    }
  });

  test('retires the replaced workspace only after the connection write commits', async () => {
    await insertTestUser({ id: USER_ID });
    try {
      const priorWorkspaceId = 'org-linear-prior';
      const priorInstallation = {
        accessToken: 'prior_tok',
        botUserId: 'linear-bot-user',
        expiresAt: null,
        organizationId: priorWorkspaceId,
      };
      const storedInstallations = new Map<string, unknown>([[priorWorkspaceId, priorInstallation]]);
      getInstallation.mockImplementation(async (organizationId: string) => {
        return storedInstallations.get(organizationId) ?? null;
      });
      setInstallation.mockImplementation(async (organizationId: string, installation: unknown) => {
        storedInstallations.set(organizationId, installation);
      });
      deleteInstallation.mockImplementation(async (organizationId: string) => {
        storedInstallations.delete(organizationId);
      });
      mockedUpsertLinearInstallation.mockRejectedValue(new Error('integration write failed'));
      const state = await createProviderState();

      const failed = await callLinearCallback(
        makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
      );
      expectRedirectLocation(failed, '/integrations/linear?error=installation_failed');
      expect(mockedRetirePreviousLinearWorkspace).not.toHaveBeenCalled();
      expect(storedInstallations.get(priorWorkspaceId)).toEqual(priorInstallation);
      expect(storedInstallations.has(ORGANIZATION_ID)).toBe(false);

      mockedUpsertLinearInstallation.mockResolvedValue({
        integration: {} as never,
        previousWorkspace: { organizationId: priorWorkspaceId, accessToken: 'prior_tok' },
      });
      const secondState = await createProviderState();
      const succeeded = await callLinearCallback(
        makeRequest(`/api/integrations/linear/callback?code=abc&state=${secondState}`)
      );
      expectRedirectLocation(succeeded, '/integrations/linear?success=installed');
      expect(mockedRetirePreviousLinearWorkspace).toHaveBeenCalledTimes(1);
      expect(mockedRetirePreviousLinearWorkspace).toHaveBeenCalledWith(
        { organizationId: priorWorkspaceId, accessToken: 'prior_tok' },
        expect.objectContaining({
          deleteChatSdkInstallation: expect.any(Function),
          deleteChatSdkIdentityCache: expect.any(Function),
        })
      );

      const retireOptions = mockedRetirePreviousLinearWorkspace.mock.calls[0]?.[1];
      const cleanupContext = { signal: new AbortController().signal, deadlineMs: 1 };
      await retireOptions?.deleteChatSdkIdentityCache?.(priorWorkspaceId, cleanupContext);
      expect(mockedUnlinkTeamKiloUsers).toHaveBeenCalledWith(
        bot.getState(),
        PLATFORM.LINEAR,
        priorWorkspaceId,
        cleanupContext
      );

      const abortedController = new AbortController();
      abortedController.abort();
      await retireOptions?.deleteChatSdkInstallation?.(priorWorkspaceId, {
        signal: abortedController.signal,
        deadlineMs: Date.now(),
      });
      expect(deleteInstallation).not.toHaveBeenCalledWith(priorWorkspaceId);

      await retireOptions?.deleteChatSdkInstallation?.(priorWorkspaceId, {
        signal: new AbortController().signal,
        deadlineMs: Date.now() + LINEAR_RETIRE_CLEANUP_TIMEOUT_MS,
      });
      expect(deleteInstallation).toHaveBeenCalledWith(priorWorkspaceId);
    } finally {
      await db.delete(kilocode_users).where(eq(kilocode_users.id, USER_ID));
    }
  });

  test('rejects a reconnect while workspace installation cleanup is still in flight', async () => {
    await insertTestUser({ id: USER_ID });
    try {
      const deleting = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const cleanupAdapter = {
        deleteInstallation: jest.fn(async () => {
          started.resolve();
          await deleting.promise;
        }),
      };
      const cleanup = deleteLinearAdapterInstallation(ORGANIZATION_ID, cleanupAdapter, {
        state: bot.getState(),
        context: {
          signal: new AbortController().signal,
          deadlineMs: Date.now() + LINEAR_RETIRE_CLEANUP_TIMEOUT_MS,
        },
      });
      await started.promise;

      const state = await createProviderState();
      const response = await callLinearCallback(
        makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
      );

      expectRedirectLocation(response, '/integrations/linear?error=installation_failed');
      expect(setInstallation).not.toHaveBeenCalled();
      expect(mockedUpsertLinearInstallation).not.toHaveBeenCalled();

      deleting.resolve();
      await cleanup;

      mockedUpsertLinearInstallation.mockResolvedValue({
        integration: {} as never,
        previousWorkspace: null,
      });
      const retryState = await createProviderState();
      const retried = await callLinearCallback(
        makeRequest(`/api/integrations/linear/callback?code=abc&state=${retryState}`)
      );

      expectRedirectLocation(retried, '/integrations/linear?success=installed');
      expect(setInstallation).toHaveBeenCalledWith(
        ORGANIZATION_ID,
        expect.objectContaining({ accessToken: 'lin_app_tok', organizationId: ORGANIZATION_ID })
      );
      expect(mockedUpsertLinearInstallation).toHaveBeenCalledTimes(1);
    } finally {
      await db.delete(kilocode_users).where(eq(kilocode_users.id, USER_ID));
    }
  });
});

describe('verifyOAuthState (self-check, to keep tests honest)', () => {
  test('rejects a tampered signature', async () => {
    expect(await verifyOAuthState('payload.badsig')).toBeNull();
  });
});

const mockedEnsureMemberOrganizationAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedCaptureException = jest.mocked(captureException);

const memberDeniedError = new TRPCError({
  code: 'UNAUTHORIZED',
  message: 'You do not have the required organizational role to access this feature',
});

async function createOrgProviderState() {
  return await createOAuthState(`org_${ORGANIZATION_ID}`, USER_ID, undefined, {
    provider: 'linear',
    purpose: 'provider_install',
  });
}

describe('GET /api/integrations/linear/callback organization authority', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConsumeProviderOAuthAttempt.mockResolvedValue(true);
    mockCancelProviderOAuthAttempt.mockResolvedValue(true);
    mockedVerifyLinearBotLinkState.mockResolvedValue(null);
    mockedEnsureMemberOrganizationAccess.mockResolvedValue('admin');
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
    } as never);
    mockedExchangeLinearOAuthCode.mockResolvedValue({
      accessToken: 'lin_app_tok',
      refreshToken: null,
      expiresIn: null,
      scope: null,
    });
    mockedFetchLinearOAuthIdentity.mockResolvedValue({
      viewerId: 'linear-bot-user',
      viewerName: 'Kilo',
      organizationId: ORGANIZATION_ID,
      organizationName: 'Acme Workspace',
    });
    mockedGetConflictingLinearInstallation.mockResolvedValue(null);
    mockedUpsertLinearInstallation.mockResolvedValue({
      integration: {} as never,
      previousWorkspace: null,
    });
    mockedBotGetAdapter.mockReturnValue({
      getInstallation: jest.fn(async () => null),
      setInstallation: jest.fn(async () => undefined),
      deleteInstallation: jest.fn(async () => undefined),
    } as never);
  });

  test('requires the organization integration role to complete an organization install', async () => {
    mockedEnsureMemberOrganizationAccess.mockRejectedValue(memberDeniedError);
    const state = await createOrgProviderState();

    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );

    expectRedirectLocation(
      response,
      `/organizations/${ORGANIZATION_ID}/integrations/linear?error=permission_required`
    );
    expect(mockedEnsureMemberOrganizationAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: USER_ID }),
      ORGANIZATION_ID,
      ORGANIZATION_MANAGE_ROLES
    );
    expect(mockConsumeProviderOAuthAttempt).not.toHaveBeenCalled();
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedUpsertLinearInstallation).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  test('reports a lost organization membership with its own error code', async () => {
    mockedEnsureMemberOrganizationAccess.mockRejectedValue(
      new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have access to this organization',
      })
    );
    const state = await createOrgProviderState();

    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );

    expectRedirectLocation(
      response,
      `/organizations/${ORGANIZATION_ID}/integrations/linear?error=organization_access_required`
    );
    expect(mockConsumeProviderOAuthAttempt).not.toHaveBeenCalled();
  });

  test.each(['admin', 'owner'] as const)(
    'completes an organization install for a %s',
    async role => {
      mockedEnsureMemberOrganizationAccess.mockResolvedValue(role);
      const state = await createOrgProviderState();

      const response = await callLinearCallback(
        makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
      );

      expectRedirectLocation(
        response,
        `/organizations/${ORGANIZATION_ID}/integrations/linear?success=installed`
      );
      expect(mockConsumeProviderOAuthAttempt).toHaveBeenCalledTimes(1);
      expect(mockedExchangeLinearOAuthCode).toHaveBeenCalledWith('abc');
      expect(mockedUpsertLinearInstallation).toHaveBeenCalledWith(
        expect.objectContaining({ owner: { type: 'org', id: ORGANIZATION_ID } }),
        expect.anything(),
        expect.anything()
      );
    }
  );

  test('does not require organization authority for a personal install', async () => {
    const state = await createProviderState();

    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );

    expectRedirectLocation(response, '/integrations/linear?success=installed');
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockConsumeProviderOAuthAttempt).toHaveBeenCalledTimes(1);
  });

  test('rejects an organization-scoped bearer token targeting another organization', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: 'org_other',
    } as never);
    const state = await createOrgProviderState();

    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );

    expectRedirectLocation(response, '/integrations?error=unauthorized');
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockConsumeProviderOAuthAttempt).not.toHaveBeenCalled();
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
  });

  test('rejects a personal-scope-only bearer token targeting an organization install', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      utsPersonalScopeOnly: true,
    } as never);
    const state = await createOrgProviderState();

    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );

    expectRedirectLocation(response, '/integrations?error=unauthorized');
    expect(mockedEnsureMemberOrganizationAccess).not.toHaveBeenCalled();
    expect(mockConsumeProviderOAuthAttempt).not.toHaveBeenCalled();
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
  });

  test('rejects an organization-scoped bearer token targeting a personal install before cancelling the attempt', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: ORGANIZATION_ID,
    } as never);
    const state = await createProviderState();

    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?error=access_denied&state=${state}`)
    );

    expectRedirectLocation(response, '/integrations?error=unauthorized');
    expect(mockCancelProviderOAuthAttempt).not.toHaveBeenCalled();
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
  });

  test('allows a personal-scope-only bearer token targeting a personal install', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      utsPersonalScopeOnly: true,
    } as never);
    const state = await createProviderState();

    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );

    expectRedirectLocation(response, '/integrations/linear?success=installed');
    expect(mockConsumeProviderOAuthAttempt).toHaveBeenCalledTimes(1);
    expect(mockedExchangeLinearOAuthCode).toHaveBeenCalledWith('abc');
  });

  test('allows a signed organization token matching the install owner case-insensitively', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: ORGANIZATION_ID.toUpperCase(),
    } as never);
    const state = await createOrgProviderState();

    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );

    expectRedirectLocation(
      response,
      `/organizations/${ORGANIZATION_ID}/integrations/linear?success=installed`
    );
    expect(mockConsumeProviderOAuthAttempt).toHaveBeenCalledTimes(1);
  });

  test('refuses an organization install when the live SSO policy denies a non-SSO session', async () => {
    mockSsoPolicy = REQUIRED_SSO_POLICY;
    const state = await createOrgProviderState();

    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );

    expectRedirectLocation(
      response,
      `/organizations/${ORGANIZATION_ID}/integrations/linear?error=sso_required`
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
    expect(mockedEnsureMemberOrganizationAccess.mock.invocationCallOrder[0]!).toBeLessThan(
      mockAssertOrganizationSso.mock.invocationCallOrder[0]!
    );
    expect(mockConsumeProviderOAuthAttempt).not.toHaveBeenCalled();
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedUpsertLinearInstallation).not.toHaveBeenCalled();
    expect(mockedCaptureException).not.toHaveBeenCalled();
  });

  test('fails closed without consuming the attempt when the SSO policy lookup is unavailable', async () => {
    mockSsoPolicy = 'error';
    const state = await createOrgProviderState();

    const response = await callLinearCallback(
      makeRequest(`/api/integrations/linear/callback?code=abc&state=${state}`)
    );

    expectRedirectLocation(
      response,
      `/organizations/${ORGANIZATION_ID}/integrations/linear?error=installation_failed`
    );
    expect(mockConsumeProviderOAuthAttempt).not.toHaveBeenCalled();
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedUpsertLinearInstallation).not.toHaveBeenCalled();
    expect(mockedCaptureException).toHaveBeenCalled();
  });
});

describe('GET /api/integrations/linear/callback bot-link flow', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSsoPolicy = { status: 'not_required', organizationId: 'org_1' };

    mockedGetUserFromAuth.mockResolvedValue({
      user: {
        id: USER_ID,
        web_session_pepper: 'web-pepper-1',
        api_token_pepper: 'api-pepper-1',
      },
      authFailedResponse: null,
    } as never);

    // The install-flow adapter must NOT be invoked when the bot-link state
    // matches; tests assert the install branch never persists an installation.
    mockedBotGetAdapter.mockReturnValue({
      getInstallation: jest.fn(async () => null),
      setInstallation: jest.fn(async () => {
        throw new Error('the workspace install flow must not run for a bot-link callback');
      }),
      deleteInstallation: jest.fn(async () => undefined),
    } as never);

    mockedVerifyLinearBotLinkState.mockResolvedValue({
      userId: USER_ID,
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
      callbackPath: '/linear/link',
    });
    mockedVerifyLinearBotLinkCookie.mockResolvedValue(true);
    mockedConsumeLinearBotLinkState.mockResolvedValue(true);
    mockedGetPlatformIntegrationById.mockResolvedValue({
      id: PLATFORM_INTEGRATION_ID,
      platform: PLATFORM.LINEAR,
      platform_installation_id: ORGANIZATION_ID,
      owned_by_organization_id: 'org_1',
      owned_by_user_id: null,
      metadata: { bot_enabled: true },
    } as never);
    mockedCanKiloUserAccessPlatformIntegration.mockResolvedValue(true);
    mockIsEnabledForBot.mockReturnValue(true);
    mockedExchangeLinearOAuthCode.mockResolvedValue({
      accessToken: 'lin_user_tok',
      refreshToken: null,
      expiresIn: 3600,
      scope: 'read',
    });
    mockedFetchLinearOAuthIdentity.mockResolvedValue({
      viewerId: OAUTH_VIEWER_LINEAR_ID,
      viewerName: 'Linear User B',
      organizationId: ORGANIZATION_ID,
      organizationName: 'Acme Workspace',
    });
    mockedRevokeLinearToken.mockResolvedValue(true);
  });

  test('rejects when state.userId does not match the session user', async () => {
    mockedVerifyLinearBotLinkState.mockResolvedValue({
      userId: OTHER_USER_ID,
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
      callbackPath: '/linear/link',
    });

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(403);
    expect(mockedVerifyLinearBotLinkCookie).not.toHaveBeenCalled();
    expect(mockedConsumeLinearBotLinkState).not.toHaveBeenCalled();
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('rejects a callback without the initiating browser binding cookie before touching Redis', async () => {
    mockedVerifyLinearBotLinkCookie.mockResolvedValue(false);

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toContain('not started in this browser');
    expect(mockedVerifyLinearBotLinkCookie).toHaveBeenCalledWith(expect.anything(), {
      userId: USER_ID,
      state: 'signed-bot-link',
    });
    expect(mockedConsumeLinearBotLinkState).not.toHaveBeenCalled();
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('rejects a replayed or missing Redis state, clears the cookie, and does not exchange the code', async () => {
    mockedConsumeLinearBotLinkState.mockResolvedValue(false);

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(400);
    await expect(response.text()).resolves.toContain('invalid, expired, or has already been used');
    expect(mockedConsumeLinearBotLinkState).toHaveBeenCalledWith('signed-bot-link', {
      userId: USER_ID,
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
    });
    expect(mockedClearLinearBotLinkCookie).toHaveBeenCalledWith(response);
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('rejects when the OAuth viewer belongs to a different Linear workspace, and revokes the proof token', async () => {
    mockedFetchLinearOAuthIdentity.mockResolvedValue({
      viewerId: OAUTH_VIEWER_LINEAR_ID,
      viewerName: 'Linear User B',
      organizationId: 'some-other-org',
      organizationName: 'Another Workspace',
    });

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(403);
    expect(mockedRevokeLinearToken).toHaveBeenCalledWith('lin_user_tok', 'access_token');
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('returns 403 when the Kilo user cannot access the integration owner', async () => {
    mockedCanKiloUserAccessPlatformIntegration.mockResolvedValue(false);

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(403);
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('returns 404 when the integration cannot be found', async () => {
    mockedGetPlatformIntegrationById.mockRejectedValue(new Error('not found'));

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(404);
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('returns 404 when the integration platform_installation_id does not match the state', async () => {
    mockedGetPlatformIntegrationById.mockResolvedValue({
      id: PLATFORM_INTEGRATION_ID,
      platform: PLATFORM.LINEAR,
      platform_installation_id: 'a-different-org',
      owned_by_organization_id: 'org_1',
      owned_by_user_id: null,
      metadata: { bot_enabled: true },
    } as never);

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(404);
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('returns 404 when bot is not enabled for the integration', async () => {
    mockIsEnabledForBot.mockReturnValue(false);

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(404);
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('renders an error page when Linear returns an OAuth error', async () => {
    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?error=access_denied&state=signed-bot-link')
    );

    expect(response.status).toBe(400);
    expect(mockedConsumeLinearBotLinkState).toHaveBeenCalledWith('signed-bot-link', {
      userId: USER_ID,
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
    });
    expect(mockedClearLinearBotLinkCookie).toHaveBeenCalledWith(response);
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('consumes the state and clears the cookie when the code is missing', async () => {
    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?state=signed-bot-link')
    );

    expect(response.status).toBe(400);
    expect(mockedConsumeLinearBotLinkState).toHaveBeenCalledWith('signed-bot-link', {
      userId: USER_ID,
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
    });
    expect(mockedClearLinearBotLinkCookie).toHaveBeenCalledWith(response);
  });

  test('happy path: links the OAuth-verified Linear viewer id, NOT the comment author id', async () => {
    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toContain('Linear account linked');

    expect(mockedVerifyLinearBotLinkCookie).toHaveBeenCalledWith(expect.anything(), {
      userId: USER_ID,
      state: 'signed-bot-link',
    });
    expect(mockedConsumeLinearBotLinkState).toHaveBeenCalledWith('signed-bot-link', {
      userId: USER_ID,
      platformIntegrationId: PLATFORM_INTEGRATION_ID,
      organizationId: ORGANIZATION_ID,
    });
    expect(mockedClearLinearBotLinkCookie).toHaveBeenCalledWith(response);
    expect(mockedExchangeLinearOAuthCode).toHaveBeenCalledWith('abc');
    expect(mockedFetchLinearOAuthIdentity).toHaveBeenCalledWith('lin_user_tok');

    expect(mockedLinkKiloUser).toHaveBeenCalledTimes(1);
    expect(mockedLinkKiloUser).toHaveBeenCalledWith(
      expect.anything(),
      {
        platform: PLATFORM.LINEAR,
        teamId: ORGANIZATION_ID,
        userId: OAUTH_VIEWER_LINEAR_ID,
      },
      USER_ID,
      expect.objectContaining({
        integrationId: PLATFORM_INTEGRATION_ID,
        organizationId: ORGANIZATION_ID,
        webSessionPepper: 'web-pepper-1',
        apiTokenPepper: 'api-pepper-1',
        browserSso: {},
      })
    );

    // The comment author's Linear user id must never reach linkKiloUser.
    expect(mockedLinkKiloUser).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: COMMENT_AUTHOR_LINEAR_ID }),
      expect.anything()
    );

    expect(mockedRevokeLinearToken).toHaveBeenCalledWith('lin_user_tok', 'access_token');
  });

  test('also revokes the refresh token if Linear returned one', async () => {
    mockedExchangeLinearOAuthCode.mockResolvedValue({
      accessToken: 'lin_user_tok',
      refreshToken: 'lin_refresh_tok',
      expiresIn: 3600,
      scope: 'read',
    });

    await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(mockedRevokeLinearToken).toHaveBeenCalledWith('lin_user_tok', 'access_token');
    expect(mockedRevokeLinearToken).toHaveBeenCalledWith('lin_refresh_tok', 'refresh_token');
  });

  test('revokes proof tokens even when linkKiloUser throws', async () => {
    mockedExchangeLinearOAuthCode.mockResolvedValue({
      accessToken: 'lin_user_tok',
      refreshToken: 'lin_refresh_tok',
      expiresIn: 3600,
      scope: 'read',
    });
    mockedLinkKiloUser.mockRejectedValueOnce(new Error('db down'));

    // The outer GET handler catches thrown errors and turns them into a
    // redirect, so we don't observe the throw here — we only care that the
    // `finally` in the bot-link handler dropped the proof tokens.
    await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(mockedLinkKiloUser).toHaveBeenCalledTimes(1);
    expect(mockedRevokeLinearToken).toHaveBeenCalledWith('lin_user_tok', 'access_token');
    expect(mockedRevokeLinearToken).toHaveBeenCalledWith('lin_refresh_tok', 'refresh_token');
  });

  test('does not invoke the workspace install flow when a bot-link state matches', async () => {
    await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(mockedGetConflictingLinearInstallation).not.toHaveBeenCalled();
    expect(mockedUpsertLinearInstallation).not.toHaveBeenCalled();
  });

  test('rejects a non-SSO session linking into an SSO-enforced organization with 403', async () => {
    mockSsoPolicy = REQUIRED_SSO_POLICY;

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toContain('This organization requires SSO sign-in');
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('rejects a session with mismatched organization SSO provenance with 403', async () => {
    mockSsoPolicy = REQUIRED_SSO_POLICY;
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      ssoSourceOrganizationId: 'some-other-org',
    } as never);

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(403);
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('allows a session that authenticated through the organization SSO provider', async () => {
    mockSsoPolicy = REQUIRED_SSO_POLICY;
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      ssoSourceOrganizationId: 'org_1',
    } as never);

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toContain('Linear account linked');
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      expect.objectContaining({
        browserSso: { ssoOrganizationId: 'org_1' },
      }),
      'org_1'
    );
    expect(mockedLinkKiloUser).toHaveBeenCalledTimes(1);
  });

  test('allows an inherited-parent SSO session via its WorkOS organization', async () => {
    mockSsoPolicy = {
      status: 'required',
      organizationId: 'org_1',
      source: 'direct_parent',
      sourceOrganizationId: 'parent-org',
      domains: ['example.com'],
      workosOrganizationId: 'org_workos_parent',
    };
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      browserSessionSsoOrganization: 'org_workos_parent',
    } as never);

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toContain('Linear account linked');
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith(
      expect.objectContaining({
        browserSso: { workosOrganizationId: 'org_workos_parent' },
      }),
      'org_1'
    );
    expect(mockedLinkKiloUser).toHaveBeenCalledTimes(1);
  });

  test('allows a session for an organization that does not require SSO', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      ssoSourceOrganizationId: 'org_1',
    } as never);

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(200);
    expect(mockedLinkKiloUser).toHaveBeenCalledTimes(1);
  });

  test('does not enforce organization SSO for a personal integration', async () => {
    mockSsoPolicy = 'error';
    mockedGetPlatformIntegrationById.mockResolvedValue({
      id: PLATFORM_INTEGRATION_ID,
      platform: PLATFORM.LINEAR,
      platform_installation_id: ORGANIZATION_ID,
      owned_by_organization_id: null,
      owned_by_user_id: USER_ID,
      metadata: { bot_enabled: true },
    } as never);

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(200);
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).toHaveBeenCalledTimes(1);
  });

  test('checks membership before organization SSO policy', async () => {
    mockSsoPolicy = 'error';
    mockedCanKiloUserAccessPlatformIntegration.mockResolvedValue(false);

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(403);
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('rejects an organization-scoped bearer token targeting another organization', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: 'org_other',
    } as never);

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(403);
    expect(mockedCanKiloUserAccessPlatformIntegration).not.toHaveBeenCalled();
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });

  test('rejects an organization-scoped bearer token targeting a personal integration', async () => {
    mockedGetPlatformIntegrationById.mockResolvedValue({
      id: PLATFORM_INTEGRATION_ID,
      platform: PLATFORM.LINEAR,
      platform_installation_id: ORGANIZATION_ID,
      owned_by_organization_id: null,
      owned_by_user_id: USER_ID,
      metadata: { bot_enabled: true },
    } as never);
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: 'org_1',
    } as never);

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(403);
    expect(mockedCanKiloUserAccessPlatformIntegration).not.toHaveBeenCalled();
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
  });

  test('rejects a personal-scope-only bearer token targeting an organization integration', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      utsPersonalScopeOnly: true,
    } as never);

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(403);
    expect(mockedCanKiloUserAccessPlatformIntegration).not.toHaveBeenCalled();
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
  });

  test('allows a personal-scope-only bearer token targeting a personal integration', async () => {
    mockSsoPolicy = 'error';
    mockedGetPlatformIntegrationById.mockResolvedValue({
      id: PLATFORM_INTEGRATION_ID,
      platform: PLATFORM.LINEAR,
      platform_installation_id: ORGANIZATION_ID,
      owned_by_organization_id: null,
      owned_by_user_id: USER_ID,
      metadata: { bot_enabled: true },
    } as never);
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      utsPersonalScopeOnly: true,
    } as never);

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(200);
    expect(mockedLinkKiloUser).toHaveBeenCalledTimes(1);
  });

  test('allows a signed organization token matching the integration owner case-insensitively', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: 'ORG_1',
    } as never);

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(200);
    expect(mockedLinkKiloUser).toHaveBeenCalledTimes(1);
  });

  test('fails closed with 503 when the organization SSO policy is unavailable', async () => {
    mockSsoPolicy = 'error';

    const response = await callLinearCallback(
      makeRequest('/api/integrations/linear/callback?code=abc&state=signed-bot-link')
    );

    expect(response.status).toBe(503);
    await expect(response.text()).resolves.toContain('Organization SSO policy is unavailable');
    expect(response.headers.get('location')).toBeNull();
    expect(mockedConsumeLinearBotLinkState).not.toHaveBeenCalled();
    expect(mockedClearLinearBotLinkCookie).not.toHaveBeenCalled();
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
    expect(mockedLinkKiloUser).not.toHaveBeenCalled();
  });
});
