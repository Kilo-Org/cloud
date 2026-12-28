import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  platform_integrations,
  slack_oauth_credentials,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { createOAuthState } from '@/lib/integrations/oauth-state';
import type { PlatformBot } from '@/lib/bot';
import { TEST_SLACK_CREDENTIAL_KEYSET_JSON } from '@/lib/integrations/platforms/slack/credential-test-keyset';
import {
  exchangeSlackOAuthCode,
  getConflictingSlackInstallation,
  SlackWorkspaceAlreadyConnectedError,
  upsertSlackInstallation,
} from '@/lib/integrations/slack-service';

const mockConsumeProviderOAuthAttempt = jest.fn(async (_input: unknown) => true);
const mockCancelProviderOAuthAttempt = jest.fn(async (_input: unknown) => true);

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@/lib/bot', () => {
  const bot = {
    initialize: jest.fn(async () => undefined),
    getAdapter: jest.fn(),
    getState: jest.fn(() => ({ kind: 'state' })),
  };
  return { getBot: async () => bot, bot };
});
jest.mock('@/lib/integrations/slack-service', () => {
  const actual = jest.requireActual('@/lib/integrations/slack-service');
  return {
    ...actual,
    upsertSlackInstallation: jest.fn(),
    exchangeSlackOAuthCode: jest.fn(),
    getConflictingSlackInstallation: jest.fn(),
  };
});
jest.mock('@/lib/integrations/provider-oauth-attempts', () => ({
  consumeProviderOAuthAttempt: (input: unknown) => mockConsumeProviderOAuthAttempt(input),
  cancelProviderOAuthAttempt: (input: unknown) => mockCancelProviderOAuthAttempt(input),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/routers/organizations/utils'),
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const bot = jest.requireMock<{ bot: PlatformBot<'slack'> }>('@/lib/bot').bot;
const mockedBotGetAdapter = jest.mocked(bot.getAdapter);
const mockedExchangeSlackOAuthCode = jest.mocked(exchangeSlackOAuthCode);
const mockedGetConflictingSlackInstallation = jest.mocked(getConflictingSlackInstallation);
const mockedUpsertSlackInstallation = jest.mocked(upsertSlackInstallation);

const USER_ID = '034489e8-19e0-4479-9d69-2edad719e847';
const TEAM_ID = 'T024BE7LD';
const createProviderState = async (returnTo?: string) =>
  await createOAuthState(`user_${USER_ID}`, USER_ID, returnTo, {
    provider: 'slack',
    purpose: 'provider_install',
  });

const INSTALLATION = {
  botToken: 'xoxb-new-token',
  botUserId: 'U0BOT',
  teamName: 'Acme Workspace',
};

function makeRequest(pathWithQuery: string) {
  return new NextRequest(`http://localhost:3000${pathWithQuery}`);
}

function expectRedirectLocation(response: Response, expectedPathWithQuery: string) {
  const location = response.headers.get('location');
  expect(location).toBeTruthy();
  const url = new URL(location ?? '');
  expect(`${url.pathname}${url.search}`).toBe(expectedPathWithQuery);
}

async function callSlackCallback(request: NextRequest) {
  const { GET } = await import('../../[platform]/callback/route');
  return GET(request, { params: Promise.resolve({ platform: 'slack' }) });
}

describe('GET /api/integrations/slack/callback', () => {
  let getInstallation: jest.Mock<Promise<unknown>, [string]>;
  let setInstallation: jest.Mock<Promise<void>, [string, unknown]>;
  let deleteInstallation: jest.Mock<Promise<void>, [string]>;

  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      SLACK_CREDENTIAL_KEYSET_JSON: TEST_SLACK_CREDENTIAL_KEYSET_JSON,
    });
    jest.clearAllMocks();
    mockConsumeProviderOAuthAttempt.mockResolvedValue(true);
    mockCancelProviderOAuthAttempt.mockResolvedValue(true);

    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
    } as never);

    mockedExchangeSlackOAuthCode.mockResolvedValue({
      installationId: TEAM_ID,
      enterpriseId: undefined,
      isEnterpriseInstall: false,
      installation: INSTALLATION,
    });
    mockedGetConflictingSlackInstallation.mockResolvedValue(null);

    getInstallation = jest.fn<Promise<unknown>, [string]>(async () => null);
    setInstallation = jest.fn<Promise<void>, [string, unknown]>(async () => undefined);
    deleteInstallation = jest.fn<Promise<void>, [string]>(async () => undefined);
    mockedBotGetAdapter.mockReturnValue({
      getInstallation,
      setInstallation,
      deleteInstallation,
    } as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('redirects to sign-in when the user is unauthenticated', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: new Response(null, { status: 401 }),
    } as never);

    const response = await callSlackCallback(makeRequest('/api/integrations/slack/callback'));

    expect(response.headers.get('location')).toContain('/users/sign_in');
  });

  test('persists the installation and the integration row', async () => {
    await insertTestUser({ id: USER_ID });
    mockedUpsertSlackInstallation.mockImplementation(
      jest.requireActual<{ upsertSlackInstallation: typeof upsertSlackInstallation }>(
        '@/lib/integrations/slack-service'
      ).upsertSlackInstallation
    );
    let rowVisibleAtAdapterSync: { platform_installation_id: string | null } | null = null;
    setInstallation.mockImplementation(async () => {
      // A separate connection sees the row only after the install transaction
      // committed, so this observes the post-commit boundary directly.
      const [row] = await db
        .select()
        .from(platform_integrations)
        .where(eq(platform_integrations.owned_by_user_id, USER_ID));
      rowVisibleAtAdapterSync = row
        ? { platform_installation_id: row.platform_installation_id }
        : null;
    });
    try {
      const state = await createProviderState();
      const response = await callSlackCallback(
        makeRequest(`/api/integrations/slack/callback?code=abc&state=${state}`)
      );

      expectRedirectLocation(response, '/integrations/slack?success=installed');
      expect(setInstallation).toHaveBeenCalledWith(TEAM_ID, INSTALLATION);
      expect(rowVisibleAtAdapterSync).toEqual({ platform_installation_id: TEAM_ID });
      const [stored] = await db
        .select()
        .from(platform_integrations)
        .where(eq(platform_integrations.owned_by_user_id, USER_ID));
      expect(stored).toMatchObject({
        platform: 'slack',
        platform_installation_id: TEAM_ID,
        platform_account_login: 'Acme Workspace',
        metadata: expect.objectContaining({ bot_user_id: 'U0BOT' }),
      });
      expect((stored.metadata as Record<string, unknown>).access_token).toBeUndefined();
      const credentialRows = await db
        .select()
        .from(slack_oauth_credentials)
        .where(eq(slack_oauth_credentials.platform_integration_id, stored.id));
      expect(credentialRows).toHaveLength(1);
    } finally {
      mockedUpsertSlackInstallation.mockReset();
      await db.delete(kilocode_users).where(eq(kilocode_users.id, USER_ID));
    }
  });

  test('redirects successful installs to returnTo when signed state carries one', async () => {
    mockedUpsertSlackInstallation.mockResolvedValue({} as never);
    const state = await createProviderState('/claw/new?step=slack');

    const response = await callSlackCallback(
      makeRequest(`/api/integrations/slack/callback?code=abc&state=${state}`)
    );

    expectRedirectLocation(response, '/claw/new?step=slack&success=slack_installed');
  });

  test('leaves the stored installation untouched when another owner holds the workspace', async () => {
    mockedGetConflictingSlackInstallation.mockResolvedValue({ id: 'pi_other' } as never);
    const state = await createProviderState();

    const response = await callSlackCallback(
      makeRequest(`/api/integrations/slack/callback?code=abc&state=${state}`)
    );

    expect(setInstallation).not.toHaveBeenCalled();
    expect(deleteInstallation).not.toHaveBeenCalled();
    expect(mockedUpsertSlackInstallation).not.toHaveBeenCalled();
    expectRedirectLocation(response, '/integrations/slack?error=workspace_already_connected');
  });

  test('does not write the adapter installation when the workspace is claimed after the check', async () => {
    mockedUpsertSlackInstallation.mockRejectedValue(
      new SlackWorkspaceAlreadyConnectedError('Prior Workspace')
    );
    const state = await createProviderState();

    const response = await callSlackCallback(
      makeRequest(`/api/integrations/slack/callback?code=abc&state=${state}`)
    );

    expect(getInstallation).not.toHaveBeenCalled();
    expect(setInstallation).not.toHaveBeenCalled();
    expect(deleteInstallation).not.toHaveBeenCalled();
    expectRedirectLocation(response, '/integrations/slack?error=workspace_already_connected');
  });

  test('does not write the adapter installation when the integration write fails', async () => {
    await insertTestUser({ id: USER_ID });
    try {
      mockedUpsertSlackInstallation.mockRejectedValue(new Error('integration write failed'));
      const state = await createProviderState();

      const response = await callSlackCallback(
        makeRequest(`/api/integrations/slack/callback?code=abc&state=${state}`)
      );

      expectRedirectLocation(response, '/integrations/slack?error=installation_failed');
      expect(getInstallation).not.toHaveBeenCalled();
      expect(setInstallation).not.toHaveBeenCalled();
      expect(deleteInstallation).not.toHaveBeenCalled();
      const stored = await db
        .select()
        .from(platform_integrations)
        .where(eq(platform_integrations.owned_by_user_id, USER_ID));
      expect(stored).toHaveLength(0);
    } finally {
      await db.delete(kilocode_users).where(eq(kilocode_users.id, USER_ID));
    }
  });

  test('completes the install when the post-commit adapter sync fails', async () => {
    await insertTestUser({ id: USER_ID });
    mockedUpsertSlackInstallation.mockImplementation(
      jest.requireActual<{ upsertSlackInstallation: typeof upsertSlackInstallation }>(
        '@/lib/integrations/slack-service'
      ).upsertSlackInstallation
    );
    setInstallation.mockRejectedValue(new Error('adapter store unavailable'));
    const { captureException } = jest.requireMock<{ captureException: jest.Mock }>(
      '@sentry/nextjs'
    );
    try {
      const state = await createProviderState();

      const response = await callSlackCallback(
        makeRequest(`/api/integrations/slack/callback?code=abc&state=${state}`)
      );

      expectRedirectLocation(response, '/integrations/slack?success=installed');
      expect(setInstallation).toHaveBeenCalledWith(TEAM_ID, INSTALLATION);
      expect(setInstallation).toHaveBeenCalledTimes(3);
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'adapter store unavailable' }),
        expect.objectContaining({
          tags: { endpoint: 'slack/callback', source: 'slack_oauth' },
          extra: { stage: 'sync_adapter_installation', attempts: 3 },
        })
      );
    } finally {
      mockedUpsertSlackInstallation.mockReset();
      await db.delete(kilocode_users).where(eq(kilocode_users.id, USER_ID));
    }
  });
});
