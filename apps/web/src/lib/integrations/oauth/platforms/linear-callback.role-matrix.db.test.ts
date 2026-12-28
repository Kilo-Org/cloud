import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { NextRequest } from 'next/server';
import { eq, inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  provider_oauth_attempts,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { createOAuthState } from '@/lib/integrations/oauth-state';
import { beginProviderOAuthAttempt } from '@/lib/integrations/provider-oauth-attempts';
import {
  exchangeLinearOAuthCode,
  fetchLinearOAuthIdentity,
  getConflictingLinearInstallation,
  upsertLinearInstallation,
} from '@/lib/integrations/linear-service';
import type { PlatformBot } from '@/lib/bot';
import { handleLinearOAuthCallback } from './linear-callback';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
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
jest.mock('@/lib/bot-identity', () => ({
  linkKiloUser: jest.fn(async () => undefined),
  unlinkTeamKiloUsers: jest.fn(async () => 0),
}));
jest.mock('@/lib/bot/linear-link-state', () => ({
  verifyLinearBotLinkState: jest.fn(async () => null),
}));
jest.mock('@/lib/bot/platforms', () => ({
  getBotPlatform: async () => ({ isEnabledForBot: jest.fn() }),
}));
jest.mock('@/lib/slack-bot/model-allow-list', () => ({
  getDefaultAllowedModel: jest.fn(async () => 'test/default-model'),
}));
jest.mock('@/lib/integrations/linear-service', () => {
  const actual = jest.requireActual('@/lib/integrations/linear-service');
  return {
    ...actual,
    exchangeLinearOAuthCode: jest.fn(),
    fetchLinearOAuthIdentity: jest.fn(),
    getConflictingLinearInstallation: jest.fn(),
    retirePreviousLinearWorkspace: jest.fn(async () => undefined),
    revokeLinearToken: jest.fn(async () => true),
    upsertLinearInstallation: jest.fn(),
  };
});

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedExchangeLinearOAuthCode = jest.mocked(exchangeLinearOAuthCode);
const mockedFetchLinearOAuthIdentity = jest.mocked(fetchLinearOAuthIdentity);
const mockedGetConflictingLinearInstallation = jest.mocked(getConflictingLinearInstallation);
const mockedUpsertLinearInstallation = jest.mocked(upsertLinearInstallation);
const bot = jest.requireMock<{ bot: PlatformBot<'linear'> }>('@/lib/bot').bot;
const mockedBotGetAdapter = jest.mocked(bot.getAdapter);

// Each test seeds five users and an organization against Postgres, which can
// exceed the default 5s hook budget under full-suite parallelism.
jest.setTimeout(30_000);

const WORKSPACE_ID = 'f1c9d0d8-2c3f-4b7e-9f61-0f5f0c2f7a10';
const ROLE_KEYS = ['owner', 'admin', 'billing_manager', 'member', 'non_member'] as const;
type RoleKey = (typeof ROLE_KEYS)[number];

let organization: Organization;
let users: Record<RoleKey, User>;
let createdOrganizationId: string | undefined;
let createdUserIds: string[] = [];

const stateHash = (state: string) => createHash('sha256').update(state).digest('hex');

async function completeOrgInstall(actor: User) {
  const state = await createOAuthState(`org_${organization.id}`, actor.id, undefined, {
    provider: 'linear',
    purpose: 'provider_install',
  });
  await beginProviderOAuthAttempt({
    actorUserId: actor.id,
    owner: { type: 'org', id: organization.id },
    provider: 'linear',
    state,
    purpose: 'provider_install',
  });
  mockedGetUserFromAuth.mockResolvedValue({
    user: { id: actor.id },
    authFailedResponse: null,
  } as never);

  const response = await handleLinearOAuthCallback(
    new NextRequest(
      `http://localhost:3000/api/integrations/linear/callback?code=code-1&state=${encodeURIComponent(state)}`
    )
  );
  const [attempt] = await db
    .select({ status: provider_oauth_attempts.status })
    .from(provider_oauth_attempts)
    .where(eq(provider_oauth_attempts.state_hash, stateHash(state)));
  return { response, attempt };
}

function redirectLocation(response: Response): { pathname: string; error: string | null } {
  const url = new URL(response.headers.get('location') ?? '');
  return { pathname: url.pathname, error: url.searchParams.get('error') };
}

afterEach(async () => {
  if (createdOrganizationId) {
    await db
      .delete(organization_memberships)
      .where(eq(organization_memberships.organization_id, createdOrganizationId));
    await db.delete(organizations).where(eq(organizations.id, createdOrganizationId));
  }
  if (createdUserIds.length > 0) {
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
  }
});

beforeEach(async () => {
  createdOrganizationId = undefined;
  createdUserIds = [];
  jest.clearAllMocks();
  const [owner, admin, billingManager, member, nonMember] = await Promise.all([
    insertTestUser(),
    insertTestUser(),
    insertTestUser(),
    insertTestUser(),
    insertTestUser(),
  ]);
  createdUserIds = [owner.id, admin.id, billingManager.id, member.id, nonMember.id];

  organization = await createTestOrganization(
    `Linear install roles ${crypto.randomUUID()}`,
    owner.id,
    0,
    {},
    false
  );
  createdOrganizationId = organization.id;
  await Promise.all([
    addUserToOrganization(organization.id, admin.id, 'admin'),
    addUserToOrganization(organization.id, billingManager.id, 'billing_manager'),
    addUserToOrganization(organization.id, member.id, 'member'),
  ]);

  users = { owner, admin, billing_manager: billingManager, member, non_member: nonMember };
  mockedExchangeLinearOAuthCode.mockResolvedValue({
    accessToken: 'lin_app_tok',
    refreshToken: null,
    expiresIn: null,
    scope: null,
  });
  mockedFetchLinearOAuthIdentity.mockResolvedValue({
    viewerId: 'linear-bot-user',
    viewerName: 'Kilo',
    organizationId: WORKSPACE_ID,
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

describe('Linear organization install completion roles', () => {
  it.each(['billing_manager', 'member'] as const)(
    'does not complete an organization install as a %s',
    async role => {
      const { response, attempt } = await completeOrgInstall(users[role]);

      expect(redirectLocation(response)).toEqual({
        pathname: `/organizations/${organization.id}/integrations/linear`,
        error: 'permission_required',
      });
      expect(attempt?.status).toBe('pending');
      expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
      expect(mockedUpsertLinearInstallation).not.toHaveBeenCalled();
    }
  );

  it('reports a missing organization membership with its own error code', async () => {
    const { response, attempt } = await completeOrgInstall(users.non_member);

    expect(redirectLocation(response)).toEqual({
      pathname: `/organizations/${organization.id}/integrations/linear`,
      error: 'organization_access_required',
    });
    expect(attempt?.status).toBe('pending');
    expect(mockedExchangeLinearOAuthCode).not.toHaveBeenCalled();
  });

  it.each(['admin', 'owner'] as const)(
    'completes and consumes the attempt for a %s',
    async role => {
      const { response, attempt } = await completeOrgInstall(users[role]);

      expect(redirectLocation(response)).toEqual({
        pathname: `/organizations/${organization.id}/integrations/linear`,
        error: null,
      });
      expect(attempt?.status).toBe('consumed');
      expect(mockedExchangeLinearOAuthCode).toHaveBeenCalledTimes(1);
      expect(mockedUpsertLinearInstallation).toHaveBeenCalledWith(
        expect.objectContaining({ owner: { type: 'org', id: organization.id } }),
        expect.anything(),
        expect.anything()
      );
    }
  );

  it('keeps a personal install available to a plain organization member', async () => {
    const actor = users.member;
    const state = await createOAuthState(`user_${actor.id}`, actor.id, undefined, {
      provider: 'linear',
      purpose: 'provider_install',
    });
    await beginProviderOAuthAttempt({
      actorUserId: actor.id,
      owner: { type: 'user', id: actor.id },
      provider: 'linear',
      state,
      purpose: 'provider_install',
    });
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: actor.id },
      authFailedResponse: null,
    } as never);

    const response = await handleLinearOAuthCallback(
      new NextRequest(
        `http://localhost:3000/api/integrations/linear/callback?code=code-1&state=${encodeURIComponent(state)}`
      )
    );

    expect(redirectLocation(response)).toEqual({ pathname: '/integrations/linear', error: null });
    const [attempt] = await db
      .select({ status: provider_oauth_attempts.status })
      .from(provider_oauth_attempts)
      .where(eq(provider_oauth_attempts.state_hash, stateHash(state)));
    expect(attempt?.status).toBe('consumed');
    expect(mockedUpsertLinearInstallation).toHaveBeenCalledWith(
      expect.objectContaining({ owner: { type: 'user', id: actor.id } }),
      expect.anything(),
      expect.anything()
    );
  });
});
