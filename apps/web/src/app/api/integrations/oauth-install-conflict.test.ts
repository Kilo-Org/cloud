import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { setImmediate } from 'node:timers/promises';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { organizations, platform_integrations, type User } from '@kilocode/db/schema';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { createOAuthState } from '@/lib/integrations/oauth-state';
import { INTEGRATION_STATUS, PLATFORM } from '@/lib/integrations/core/constants';
import { TEST_SLACK_CREDENTIAL_KEYSET_JSON } from '@/lib/integrations/platforms/slack/credential-test-keyset';
import type * as SlackService from '@/lib/integrations/slack-service';

const mockInstallations = new Map<string, unknown>();
const mockIdentityLinks = new Map<string, Set<string>>();
const mockGetInstallation = jest.fn(async (installationId: string) => {
  return mockInstallations.get(installationId) ?? null;
});
const mockSetInstallation = jest.fn(async (installationId: string, installation: unknown) => {
  mockInstallations.set(installationId, installation);
});
const mockDeleteInstallation = jest.fn(async (installationId: string) => {
  mockInstallations.delete(installationId);
});
const mockUnlinkTeamKiloUsers = jest.fn(
  async (_state: unknown, platform: string, teamId: string) => {
    mockIdentityLinks.delete(`${platform}:${teamId}`);
    return 0;
  }
);
const mockLinearOrganizationId = { current: 'linear-workspace' };
const mockSlackAccess = jest.fn();
const mockConsumeProviderOAuthAttempt = jest.fn(async (_input: unknown) => true);
let mockSlackConflictingHook:
  | ((
      ...args: Parameters<typeof SlackService.getConflictingSlackInstallation>
    ) => ReturnType<typeof SlackService.getConflictingSlackInstallation>)
  | undefined;

jest.mock('@/lib/integrations/slack-service', () => {
  const actual = jest.requireActual<typeof SlackService>('@/lib/integrations/slack-service');
  return {
    ...actual,
    getConflictingSlackInstallation: async (
      ...args: Parameters<typeof actual.getConflictingSlackInstallation>
    ) => {
      if (mockSlackConflictingHook) {
        return await mockSlackConflictingHook(...args);
      }
      return await actual.getConflictingSlackInstallation(...args);
    },
  };
});

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/routers/organizations/utils'
  ),
  ensureMemberOrganizationAccess: jest.fn(),
}));
jest.mock('@/lib/slack-bot/model-allow-list', () => ({
  getDefaultAllowedModel: jest.fn(async () => 'test/default-model'),
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/config.server'),
  LINEAR_CLIENT_ID: 'test-linear-client-id',
  SLACK_CLIENT_ID: 'test-slack-client-id',
}));
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
jest.mock('@linear/sdk', () => ({
  LinearClient: jest.fn(() => ({
    client: {
      rawRequest: jest.fn(async () => ({
        data: {
          viewer: {
            id: 'linear-bot-user',
            displayName: 'Kilo',
            name: 'Kilo Bot',
            organization: {
              id: mockLinearOrganizationId.current,
              name: 'Victim Workspace',
              urlKey: 'victim',
            },
          },
        },
      })),
    },
  })),
}));
jest.mock('@slack/web-api', () => ({
  WebClient: jest.fn(() => ({ oauth: { v2: { access: mockSlackAccess } } })),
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
    getAdapter: jest.fn(() => ({
      getInstallation: (installationId: string) => mockGetInstallation(installationId),
      setInstallation: (installationId: string, installation: unknown) =>
        mockSetInstallation(installationId, installation),
      deleteInstallation: (installationId: string) => mockDeleteInstallation(installationId),
    })),
    getState: jest.fn(() => state),
  };
  return { getBot: async () => bot };
});
jest.mock('@/lib/bot-identity', () => ({
  linkKiloUser: jest.fn(async () => undefined),
  unlinkTeamKiloUsers: (state: unknown, platform: string, teamId: string) =>
    mockUnlinkTeamKiloUsers(state, platform, teamId),
}));
jest.mock('@/lib/bot/linear-link-state', () => ({
  verifyLinearBotLinkState: jest.fn(async () => null),
}));
jest.mock('@/lib/bot/platform-helpers', () => ({
  getPlatformIntegrationById: jest.fn(),
  canKiloUserAccessPlatformIntegration: jest.fn(),
}));
jest.mock('@/lib/bot/platforms', () => ({
  getBotPlatform: jest.fn(),
}));
jest.mock('@/lib/integrations/provider-oauth-attempts', () => ({
  consumeProviderOAuthAttempt: (input: unknown) => mockConsumeProviderOAuthAttempt(input),
  cancelProviderOAuthAttempt: jest.fn(async () => true),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

const createProviderState = async (userId: string, platform: 'linear' | 'slack') =>
  await createOAuthState(`user_${userId}`, userId, undefined, {
    provider: platform,
    purpose: 'provider_install',
  });

async function callCallback(platform: 'linear' | 'slack', query: string) {
  const { GET } = await import('./[platform]/callback/route');
  return GET(
    new NextRequest(`http://localhost:3000/api/integrations/${platform}/callback${query}`),
    {
      params: Promise.resolve({ platform }),
    }
  );
}

function redirectPath(response: Response) {
  const location = response.headers.get('location');
  const url = new URL(location ?? '');
  return `${url.pathname}${url.search}`;
}

async function seedIntegration(user: User, platform: 'linear' | 'slack', installationId: string) {
  const [row] = await db
    .insert(platform_integrations)
    .values({
      owned_by_user_id: user.id,
      owned_by_organization_id: null,
      platform,
      integration_type: 'oauth',
      platform_installation_id: installationId,
      platform_account_id: installationId,
      platform_account_login: 'Existing Workspace',
      scopes: [],
      integration_status: INTEGRATION_STATUS.ACTIVE,
      metadata: { bot_enabled: true },
      installed_at: '2026-01-01T00:00:00.000Z',
    })
    .returning();
  return row;
}

async function findIntegration(ownerUserId: string, platform: 'linear' | 'slack') {
  const [row] = await db
    .select()
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.owned_by_user_id, ownerUserId),
        eq(platform_integrations.platform, platform)
      )
    );
  return row ?? null;
}

const existingLinearInstallation = {
  accessToken: 'existing-linear-token',
  botUserId: 'linear-bot-user',
  expiresAt: null,
  organizationId: 'linear-workspace',
};
const existingSlackInstallation = {
  botToken: 'xoxb-existing-token',
  botUserId: 'U0EXISTING',
  teamName: 'Existing Team',
};

let owner: User;
let otherOwner: User;

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    LINEAR_CLIENT_SECRET: 'fixture-linear-client-secret',
    SLACK_CLIENT_SECRET: 'fixture-slack-client-secret',
    SLACK_CREDENTIAL_KEYSET_JSON: TEST_SLACK_CREDENTIAL_KEYSET_JSON,
  });
  mockInstallations.clear();
  mockIdentityLinks.clear();
  jest.clearAllMocks();
  mockConsumeProviderOAuthAttempt.mockResolvedValue(true);
  mockLinearOrganizationId.current = 'linear-workspace';
  mockSlackConflictingHook = undefined;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === 'https://api.linear.app/oauth/token') {
      return new Response(JSON.stringify({ access_token: 'lin-app-token', expires_in: 86_400 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected outbound request: ${url}`);
  }) as typeof fetch;

  mockSlackAccess.mockResolvedValue({
    ok: true,
    access_token: 'xoxb-new-token',
    bot_user_id: 'U0BOT',
    team: { id: 'T0TEAM', name: 'Acme Workspace' },
    is_enterprise_install: false,
  });

  mockedGetUserFromAuth.mockResolvedValue({
    user: { id: otherOwner.id },
    authFailedResponse: null,
  } as never);
});

beforeAll(async () => {
  owner = await insertTestUser({
    google_user_email: 'oauth-conflict-owner@example.com',
    google_user_name: 'OAuth Conflict Owner',
  });
  otherOwner = await insertTestUser({
    google_user_email: 'oauth-conflict-other@example.com',
    google_user_name: 'OAuth Conflict Other',
  });
});

afterEach(async () => {
  jest.restoreAllMocks();
  for (const user of [owner, otherOwner]) {
    await db
      .delete(platform_integrations)
      .where(eq(platform_integrations.owned_by_user_id, user.id));
  }
});

describe('Linear install callback against the real integration row', () => {
  test('rejects a workspace held by another owner without changing its installation or links', async () => {
    const victimRow = await seedIntegration(owner, PLATFORM.LINEAR, 'linear-workspace');
    mockInstallations.set('linear-workspace', existingLinearInstallation);
    mockIdentityLinks.set('linear:linear-workspace', new Set(['linear-user-1']));

    const response = await callCallback(
      'linear',
      `?code=abc&state=${await createProviderState(otherOwner.id, 'linear')}`
    );

    expect(redirectPath(response)).toBe('/integrations/linear?error=workspace_already_connected');
    expect(mockSetInstallation).not.toHaveBeenCalled();
    expect(mockDeleteInstallation).not.toHaveBeenCalled();
    expect(mockInstallations.get('linear-workspace')).toBe(existingLinearInstallation);
    expect(mockIdentityLinks.get('linear:linear-workspace')).toEqual(new Set(['linear-user-1']));
    expect(mockUnlinkTeamKiloUsers).not.toHaveBeenCalled();

    const unchanged = await findIntegration(owner.id, PLATFORM.LINEAR);
    expect(unchanged).toMatchObject({
      id: victimRow.id,
      platform_installation_id: 'linear-workspace',
      platform_account_login: 'Existing Workspace',
      integration_status: INTEGRATION_STATUS.ACTIVE,
      metadata: { bot_enabled: true },
      updated_at: victimRow.updated_at,
    });
    expect(await findIntegration(otherOwner.id, PLATFORM.LINEAR)).toBeNull();
  });

  test('connects an unclaimed workspace and stores its installation and row', async () => {
    mockLinearOrganizationId.current = 'linear-workspace-new';

    const response = await callCallback(
      'linear',
      `?code=abc&state=${await createProviderState(otherOwner.id, 'linear')}`
    );

    expect(redirectPath(response)).toBe('/integrations/linear?success=installed');
    expect(mockInstallations.get('linear-workspace-new')).toMatchObject({
      accessToken: 'lin-app-token',
      botUserId: 'linear-bot-user',
      organizationId: 'linear-workspace-new',
    });

    const row = await findIntegration(otherOwner.id, PLATFORM.LINEAR);
    expect(row).toMatchObject({
      platform_installation_id: 'linear-workspace-new',
      platform_account_login: 'Victim Workspace',
      integration_status: INTEGRATION_STATUS.ACTIVE,
      metadata: expect.objectContaining({ bot_enabled: true, bot_user_id: 'linear-bot-user' }),
    });
  });
});

describe('Slack install callback against the real integration row', () => {
  test('rejects a workspace held by another owner without changing its installation or links', async () => {
    const victimRow = await seedIntegration(owner, PLATFORM.SLACK, 'T0TEAM');
    mockInstallations.set('T0TEAM', existingSlackInstallation);
    mockIdentityLinks.set('slack:T0TEAM', new Set(['slack-user-1']));

    const response = await callCallback(
      'slack',
      `?code=abc&state=${await createProviderState(otherOwner.id, 'slack')}`
    );

    expect(redirectPath(response)).toBe('/integrations/slack?error=workspace_already_connected');
    expect(mockSetInstallation).not.toHaveBeenCalled();
    expect(mockDeleteInstallation).not.toHaveBeenCalled();
    expect(mockInstallations.get('T0TEAM')).toBe(existingSlackInstallation);
    expect(mockIdentityLinks.get('slack:T0TEAM')).toEqual(new Set(['slack-user-1']));

    const unchanged = await findIntegration(owner.id, PLATFORM.SLACK);
    expect(unchanged).toMatchObject({
      id: victimRow.id,
      platform_installation_id: 'T0TEAM',
      integration_status: INTEGRATION_STATUS.ACTIVE,
      updated_at: victimRow.updated_at,
    });
    expect(await findIntegration(otherOwner.id, PLATFORM.SLACK)).toBeNull();
  });

  test('rejects an installation whose workspace resolves to another owner', async () => {
    const victimRow = await seedIntegration(owner, PLATFORM.SLACK, 'T0LEGACY');
    await db
      .update(platform_integrations)
      .set({ platform_installation_id: null })
      .where(eq(platform_integrations.id, victimRow.id));
    mockSlackAccess.mockResolvedValue({
      ok: true,
      access_token: 'xoxb-new-token',
      bot_user_id: 'U0BOT',
      team: { id: 'T0LEGACY', name: 'Legacy Workspace' },
      is_enterprise_install: false,
    });
    mockInstallations.set('T0LEGACY', existingSlackInstallation);

    const response = await callCallback(
      'slack',
      `?code=abc&state=${await createProviderState(otherOwner.id, 'slack')}`
    );

    expect(redirectPath(response)).toBe('/integrations/slack?error=workspace_already_connected');
    expect(mockSetInstallation).not.toHaveBeenCalled();
    expect(mockInstallations.get('T0LEGACY')).toBe(existingSlackInstallation);
    expect(await findIntegration(otherOwner.id, PLATFORM.SLACK)).toBeNull();

    const [unchanged] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, victimRow.id));
    expect(unchanged).toMatchObject({
      platform_installation_id: null,
      platform_account_id: 'T0LEGACY',
      integration_status: INTEGRATION_STATUS.ACTIVE,
    });
  });

  test('rejects an installation when another owner also records the workspace', async () => {
    const ownRow = await seedIntegration(otherOwner, PLATFORM.SLACK, 'T0SHARED');
    await db
      .update(platform_integrations)
      .set({ platform_installation_id: null })
      .where(eq(platform_integrations.id, ownRow.id));
    await db.insert(platform_integrations).values({
      owned_by_user_id: owner.id,
      owned_by_organization_id: null,
      platform: PLATFORM.SLACK,
      integration_type: 'oauth',
      platform_installation_id: null,
      platform_account_id: 'T0SHARED',
      platform_account_login: 'Shared Workspace',
      scopes: [],
      integration_status: INTEGRATION_STATUS.ACTIVE,
      installed_at: '2026-01-01T00:00:00.000Z',
    });
    mockSlackAccess.mockResolvedValue({
      ok: true,
      access_token: 'xoxb-new-token',
      bot_user_id: 'U0BOT',
      team: { id: 'T0SHARED', name: 'Shared Workspace' },
      is_enterprise_install: false,
    });

    const response = await callCallback(
      'slack',
      `?code=abc&state=${await createProviderState(otherOwner.id, 'slack')}`
    );

    expect(redirectPath(response)).toBe('/integrations/slack?error=workspace_already_connected');
    expect(mockSetInstallation).not.toHaveBeenCalled();

    const [unchanged] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, ownRow.id));
    expect(unchanged).toMatchObject({
      platform_installation_id: null,
      platform_account_id: 'T0SHARED',
      integration_status: INTEGRATION_STATUS.ACTIVE,
    });
  });

  test('re-connects a workspace to the owner that holds it', async () => {
    const canonicalRow = await seedIntegration(otherOwner, PLATFORM.SLACK, 'T0TEAM');
    const [detached] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: owner.id,
        owned_by_organization_id: null,
        platform: PLATFORM.SLACK,
        integration_type: 'oauth',
        platform_installation_id: null,
        platform_account_id: 'T0TEAM',
        platform_account_login: 'Existing Workspace',
        scopes: [],
        integration_status: INTEGRATION_STATUS.SUSPENDED,
        suspended_at: '2026-10-20T00:00:00.000Z',
        suspended_by: 'duplicate_slack_workspace_migration',
        metadata: {
          bot_enabled: true,
          duplicate_slack_platform_installation_id: 'T0TEAM',
        },
        installed_at: '2026-01-01T00:00:00.000Z',
      })
      .returning();

    const response = await callCallback(
      'slack',
      `?code=abc&state=${await createProviderState(otherOwner.id, 'slack')}`
    );

    expect(redirectPath(response)).toBe('/integrations/slack?success=installed');

    const [reauthorized] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, canonicalRow.id));
    expect(reauthorized).toMatchObject({
      platform_installation_id: 'T0TEAM',
      integration_status: INTEGRATION_STATUS.ACTIVE,
      suspended_at: null,
    });

    const [detachedAfter] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, detached.id));
    expect(detachedAfter).toMatchObject({
      platform_installation_id: null,
      platform_account_id: 'T0TEAM',
      integration_status: INTEGRATION_STATUS.SUSPENDED,
    });
  });

  test('connects an unclaimed workspace and stores its installation and row', async () => {
    mockSlackAccess.mockResolvedValue({
      ok: true,
      access_token: 'xoxb-new-token',
      bot_user_id: 'U0BOT',
      team: { id: 'T0NEWTEAM', name: 'New Workspace' },
      is_enterprise_install: false,
    });

    const response = await callCallback(
      'slack',
      `?code=abc&state=${await createProviderState(otherOwner.id, 'slack')}`
    );

    expect(redirectPath(response)).toBe('/integrations/slack?success=installed');
    expect(mockInstallations.get('T0NEWTEAM')).toMatchObject({
      botToken: 'xoxb-new-token',
      botUserId: 'U0BOT',
      teamName: 'New Workspace',
    });

    const row = await findIntegration(otherOwner.id, PLATFORM.SLACK);
    expect(row).toMatchObject({
      platform_installation_id: 'T0NEWTEAM',
      platform_account_login: 'New Workspace',
      integration_status: INTEGRATION_STATUS.ACTIVE,
      metadata: expect.objectContaining({ bot_user_id: 'U0BOT' }),
    });
  });

  test('completes an authorized organization workspace update', async () => {
    const organization = await createTestOrganization('Callback Workspace', otherOwner.id, 0);
    try {
      const [existing] = await db
        .insert(platform_integrations)
        .values({
          owned_by_organization_id: organization.id,
          platform: PLATFORM.SLACK,
          integration_type: 'oauth',
          platform_installation_id: 'T0PREVIOUS',
          platform_account_id: 'T0PREVIOUS',
          platform_account_login: 'Previous Workspace',
          integration_status: INTEGRATION_STATUS.ACTIVE,
          metadata: { model_slug: 'test/selected-model' },
        })
        .returning();
      const state = await createOAuthState(`org_${organization.id}`, otherOwner.id, undefined, {
        provider: 'slack',
        purpose: 'provider_install',
      });
      const response = await callCallback('slack', `?code=abc&state=${state}`);

      expect(redirectPath(response)).toBe(
        `/organizations/${organization.id}/integrations/slack?success=installed`
      );
      const [stored] = await db
        .select()
        .from(platform_integrations)
        .where(eq(platform_integrations.id, existing.id));
      expect(stored).toMatchObject({
        owned_by_organization_id: organization.id,
        platform_installation_id: 'T0TEAM',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        metadata: expect.objectContaining({ model_slug: 'test/selected-model' }),
      });
      expect(mockInstallations.get('T0TEAM')).toMatchObject({ botUserId: 'U0BOT' });
    } finally {
      await db.delete(organizations).where(eq(organizations.id, organization.id));
    }
  });
});

test.each(['slack', 'linear'] as const)(
  '%s workspace installation serialization',
  async platform => {
    const installationId = platform === 'slack' ? 'T0TEAM' : 'linear-workspace';
    const firstWrite = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    if (platform === 'linear') {
      mockSetInstallation.mockImplementationOnce(async (id, installation) => {
        mockInstallations.set(id, installation);
        firstWrite.resolve();
        await releaseFirst.promise;
      });
    } else {
      let gated = false;
      mockSlackConflictingHook = async (...args) => {
        if (!gated) {
          gated = true;
          firstWrite.resolve();
          await releaseFirst.promise;
        }
        const actual = jest.requireActual<typeof SlackService>('@/lib/integrations/slack-service');
        return await actual.getConflictingSlackInstallation(...args);
      };
    }
    mockedGetUserFromAuth
      .mockResolvedValueOnce({ user: { id: owner.id }, authFailedResponse: null } as never)
      .mockResolvedValueOnce({ user: { id: otherOwner.id }, authFailedResponse: null } as never);

    const winner = callCallback(
      platform,
      `?code=first&state=${await createProviderState(owner.id, platform)}`
    );
    await firstWrite.promise;
    const storedInstallation = mockInstallations.get(installationId);
    const contender = callCallback(
      platform,
      `?code=second&state=${await createProviderState(otherOwner.id, platform)}`
    );

    const abort = new AbortController();
    const waitingForLock = (async () => {
      const deadline = Date.now() + 2000;
      while (!abort.signal.aborted && Date.now() < deadline) {
        const waiting = await db.execute(sql`
        SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      `);
        if (waiting.rows.length > 0) return 'waiting';
        await setImmediate();
      }
      return 'timeout';
    })();
    let progress;
    try {
      progress = await Promise.race([waitingForLock, contender.then(() => 'completed')]);
    } finally {
      abort.abort();
      await waitingForLock;
      releaseFirst.resolve();
    }

    const [winnerResponse, contenderResponse] = await Promise.all([winner, contender]);
    expect(progress).toBe('waiting');
    expect(redirectPath(winnerResponse)).toBe(`/integrations/${platform}?success=installed`);
    expect(redirectPath(contenderResponse)).toBe(
      `/integrations/${platform}?error=workspace_already_connected`
    );
    if (platform === 'linear') {
      expect(mockInstallations.get(installationId)).toBe(storedInstallation);
    } else {
      expect(mockSetInstallation).toHaveBeenCalledTimes(1);
      expect(mockInstallations.get(installationId)).toMatchObject({
        botToken: expect.any(String),
      });
    }
    expect(mockDeleteInstallation).not.toHaveBeenCalled();
    expect(await findIntegration(owner.id, platform)).toMatchObject({
      platform_installation_id: installationId,
      integration_status: INTEGRATION_STATUS.ACTIVE,
    });
    expect(await findIntegration(otherOwner.id, platform)).toBeNull();
  }
);
