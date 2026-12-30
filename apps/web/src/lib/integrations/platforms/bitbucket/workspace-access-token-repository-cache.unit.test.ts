/* eslint-disable drizzle/enforce-delete-with-where */
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import {
  kilocode_users,
  organizations,
  platform_access_token_credentials,
  platform_integrations,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { eq } from 'drizzle-orm';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type {
  BitbucketRepositoryListOutcome,
  BitbucketRepositoryListResult,
} from './token-service-client';
import type * as TokenServiceClientModule from './token-service-client';
import type * as RepositoryCacheParseModule from './workspace-access-token-repository-cache-parse';
import type {
  BitbucketRepositoryCacheKey,
  ParsedCachedBitbucketRepositories,
} from './workspace-access-token-repository-cache-parse';
import type {
  getBitbucketCodeReviewerReadiness as GetReadiness,
  getBitbucketWorkspaceAccessTokenStatus as GetStatus,
  loadBitbucketWorkspaceAuthorizationSnapshot as LoadSnapshot,
  readCachedBitbucketWorkspaceAccessTokenRepositories as ReadCachedRepositories,
  refreshBitbucketWorkspaceAccessTokenRepositories as RefreshRepositories,
  refreshBitbucketWorkspaceAccessTokenRepositoriesForMember as RefreshRepositoriesForMember,
} from './workspace-access-token-repository-cache';

const mockFetchBitbucketRepositoriesFromTokenService =
  jest.fn<
    (
      kiloUserId: string,
      organizationId: string
    ) => Promise<BitbucketRepositoryListResult | BitbucketRepositoryListOutcome>
  >();

jest.mock('./workspace-access-token-repository-cache-parse', () => {
  const actual = jest.requireActual<typeof RepositoryCacheParseModule>(
    './workspace-access-token-repository-cache-parse'
  );
  return {
    ...actual,
    parseCachedBitbucketRepositories: jest.fn(actual.parseCachedBitbucketRepositories),
  };
});

jest.mock('./token-service-client', () => ({
  BitbucketRepositorySchema:
    jest.requireActual<typeof TokenServiceClientModule>('./token-service-client')
      .BitbucketRepositorySchema,
  fetchBitbucketWorkspaceAccessTokenRepositoriesOutcome: async (
    kiloUserId: string,
    organizationId: string
  ) => {
    const answer = await mockFetchBitbucketRepositoriesFromTokenService(kiloUserId, organizationId);
    return 'result' in answer ? answer : { result: answer, refusal: false };
  },
}));

const WORKSPACE_UUID = '11111111-1111-4111-8111-111111111111';
const REPOSITORY_UUID = '22222222-2222-4222-8222-222222222222';
const REFRESHED_REPOSITORY_UUID = '33333333-3333-4333-8333-333333333333';
const CACHED_AT = '2026-06-24T08:00:00.000Z';
const CACHED_REPOSITORY = {
  id: REPOSITORY_UUID,
  name: 'API',
  full_name: 'acme/api',
  private: true,
  default_branch: 'main',
};
const REFRESHED_REPOSITORY = {
  id: REFRESHED_REPOSITORY_UUID,
  workspaceUuid: WORKSPACE_UUID,
  name: 'Web',
  fullName: 'acme/web',
  private: false,
};

let BITBUCKET_REPOSITORY_CACHE_MAX_ENTRIES: number;
let BITBUCKET_REPOSITORY_CACHE_TTL_MS: number;
let getCachedBitbucketRepositories: typeof RepositoryCacheParseModule.getCachedBitbucketRepositories;
let invalidateBitbucketRepositoryCache: typeof RepositoryCacheParseModule.invalidateBitbucketRepositoryCache;
let setCachedBitbucketRepositories: typeof RepositoryCacheParseModule.setCachedBitbucketRepositories;
let parseCachedMock: jest.MockedFunction<
  typeof RepositoryCacheParseModule.parseCachedBitbucketRepositories
>;

let getBitbucketWorkspaceAccessTokenStatus: typeof GetStatus;
let getBitbucketCodeReviewerReadiness: typeof GetReadiness;
let loadBitbucketWorkspaceAuthorizationSnapshot: typeof LoadSnapshot;
let readCachedBitbucketWorkspaceAccessTokenRepositories: typeof ReadCachedRepositories;
let refreshBitbucketWorkspaceAccessTokenRepositories: typeof RefreshRepositories;
let refreshBitbucketWorkspaceAccessTokenRepositoriesForMember: typeof RefreshRepositoriesForMember;

function assertNoRepositoryProjection(calls: ReadonlyArray<ReadonlyArray<unknown>>) {
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) {
    const selection = call[0];
    const keys =
      selection && typeof selection === 'object'
        ? Object.keys(selection as Record<string, unknown>)
        : [];
    expect(keys).not.toContain('repositories');
  }
}

function cacheKey(
  overrides: Partial<BitbucketRepositoryCacheKey> = {}
): BitbucketRepositoryCacheKey {
  return {
    integrationId: 'integration-1',
    workspaceUuid: WORKSPACE_UUID,
    workspaceSlug: 'acme',
    repositoriesSyncedAt: CACHED_AT,
    repositoryCount: 1,
    ...overrides,
  };
}

function parsedValue(): ParsedCachedBitbucketRepositories {
  return {
    status: 'available',
    repositories: [
      {
        id: REPOSITORY_UUID,
        workspaceUuid: WORKSPACE_UUID,
        name: 'API',
        fullName: 'acme/api',
        private: true,
        defaultBranch: 'main',
      },
    ],
    syncedAt: CACHED_AT,
  };
}

async function insertIntegration(organizationId: string, actorUserId: string) {
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: organizationId,
      owned_by_user_id: null,
      created_by_user_id: actorUserId,
      platform: 'bitbucket',
      integration_type: 'workspace_access_token',
      platform_account_id: WORKSPACE_UUID,
      platform_account_login: 'acme',
      platform_installation_id: null,
      repository_access: 'all',
      repositories: [CACHED_REPOSITORY],
      repositories_synced_at: CACHED_AT,
      integration_status: 'active',
      metadata: { displayName: 'Acme Workspace' },
    })
    .returning();
  if (!integration) throw new Error('Expected static Bitbucket integration');

  await db.insert(platform_access_token_credentials).values({
    platform_integration_id: integration.id,
    token_encrypted: 'ciphertext',
    expires_at: '2030-01-01T23:59:59.999Z',
    provider_credential_type: 'workspace_access_token',
    provider_scopes: ['account', 'pullrequest', 'repository', 'repository:write', 'webhook'],
    provider_verified_at: CACHED_AT,
    credential_version: 1,
    last_validated_at: CACHED_AT,
  });

  return integration;
}

describe('Bitbucket parsed repository cache unit behavior', () => {
  let user: User;
  let organization: Organization;

  beforeAll(async () => {
    const repositoryCacheParse = await import('./workspace-access-token-repository-cache-parse');
    BITBUCKET_REPOSITORY_CACHE_MAX_ENTRIES =
      repositoryCacheParse.BITBUCKET_REPOSITORY_CACHE_MAX_ENTRIES;
    BITBUCKET_REPOSITORY_CACHE_TTL_MS = repositoryCacheParse.BITBUCKET_REPOSITORY_CACHE_TTL_MS;
    getCachedBitbucketRepositories = repositoryCacheParse.getCachedBitbucketRepositories;
    invalidateBitbucketRepositoryCache = repositoryCacheParse.invalidateBitbucketRepositoryCache;
    setCachedBitbucketRepositories = repositoryCacheParse.setCachedBitbucketRepositories;
    parseCachedMock = jest.mocked(repositoryCacheParse.parseCachedBitbucketRepositories);
    ({
      getBitbucketWorkspaceAccessTokenStatus,
      getBitbucketCodeReviewerReadiness,
      loadBitbucketWorkspaceAuthorizationSnapshot,
      readCachedBitbucketWorkspaceAccessTokenRepositories,
      refreshBitbucketWorkspaceAccessTokenRepositories,
      refreshBitbucketWorkspaceAccessTokenRepositoriesForMember,
    } = await import('./workspace-access-token-repository-cache'));
    user = await insertTestUser();
    organization = await createTestOrganization('Bitbucket Repository Cache Unit Org', user.id, 0);
  });

  afterEach(async () => {
    invalidateBitbucketRepositoryCache();
    jest.clearAllMocks();
    await db.delete(platform_access_token_credentials);
    await db.delete(platform_integrations);
  });

  afterAll(async () => {
    await db.delete(organizations);
    await db.delete(kilocode_users);
  });

  it('returns a defensive copy of the cached repositories and their entries', () => {
    const key = cacheKey();
    const input = parsedValue();
    setCachedBitbucketRepositories(key, input);
    input.repositories[0]!.name = 'mutated-input';

    const first = getCachedBitbucketRepositories(key);
    expect(first).toEqual(parsedValue());
    first?.repositories.push(parsedValue().repositories[0]!);
    first!.repositories[0]!.name = 'mutated-return';

    const second = getCachedBitbucketRepositories(key);
    expect(second).toEqual(parsedValue());
    expect(second?.repositories).toHaveLength(1);
  });

  it('expires cached entries after the bounded TTL', () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date('2026-06-24T10:00:00.000Z'));
      const key = cacheKey();
      setCachedBitbucketRepositories(key, parsedValue());

      jest.advanceTimersByTime(BITBUCKET_REPOSITORY_CACHE_TTL_MS - 1);
      expect(getCachedBitbucketRepositories(key)).not.toBeNull();

      jest.advanceTimersByTime(1);
      expect(getCachedBitbucketRepositories(key)).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('evicts the least recently used entry when the cache reaches its bound', () => {
    const keys = Array.from({ length: BITBUCKET_REPOSITORY_CACHE_MAX_ENTRIES }, (_, index) =>
      cacheKey({ integrationId: `integration-${index}`, repositoryCount: 1 })
    );
    for (const [index, key] of keys.entries()) {
      setCachedBitbucketRepositories(key, {
        ...parsedValue(),
        repositories: [{ ...parsedValue().repositories[0]!, id: `id-${index}` }],
      });
    }

    // Touch the oldest entry so the second entry becomes the eviction candidate.
    expect(getCachedBitbucketRepositories(keys[0]!)).not.toBeNull();
    setCachedBitbucketRepositories(cacheKey({ integrationId: 'integration-new' }), parsedValue());

    expect(getCachedBitbucketRepositories(keys[0]!)).not.toBeNull();
    expect(getCachedBitbucketRepositories(keys[1]!)).toBeNull();
  });

  it('purges expired entries before evicting a live LRU entry', () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date('2026-06-24T10:00:00.000Z'));
      const staleKey = cacheKey({ integrationId: 'integration-stale' });
      setCachedBitbucketRepositories(staleKey, parsedValue());

      // Insert the remaining entries just before the stale entry expires so they
      // stay live after it does.
      jest.advanceTimersByTime(BITBUCKET_REPOSITORY_CACHE_TTL_MS - 5);
      const liveKeys = Array.from(
        { length: BITBUCKET_REPOSITORY_CACHE_MAX_ENTRIES - 1 },
        (_, index) => cacheKey({ integrationId: `integration-live-${index}` })
      );
      for (const liveKey of liveKeys) {
        setCachedBitbucketRepositories(liveKey, parsedValue());
      }

      // Reading the stale entry makes it the most recently used while its TTL
      // still expires on the original schedule.
      expect(getCachedBitbucketRepositories(staleKey)).not.toBeNull();
      jest.advanceTimersByTime(6);

      setCachedBitbucketRepositories(cacheKey({ integrationId: 'integration-new' }), parsedValue());

      expect(getCachedBitbucketRepositories(staleKey)).toBeNull();
      expect(getCachedBitbucketRepositories(liveKeys[0]!)).not.toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('invalidates only the requested integration entries', () => {
    const firstKey = cacheKey({ integrationId: 'integration-a' });
    const secondKey = cacheKey({ integrationId: 'integration-b' });
    setCachedBitbucketRepositories(firstKey, parsedValue());
    setCachedBitbucketRepositories(secondKey, parsedValue());

    invalidateBitbucketRepositoryCache('integration-a');

    expect(getCachedBitbucketRepositories(firstKey)).toBeNull();
    expect(getCachedBitbucketRepositories(secondKey)).not.toBeNull();
  });

  it('parses an integration repository list once across repeated status loads', async () => {
    await insertIntegration(organization.id, user.id);

    await expect(getBitbucketWorkspaceAccessTokenStatus(organization.id)).resolves.toMatchObject({
      status: 'connected',
      repositoryCache: {
        status: 'available',
        repositories: [expect.objectContaining({ id: REPOSITORY_UUID })],
      },
    });
    await expect(getBitbucketWorkspaceAccessTokenStatus(organization.id)).resolves.toMatchObject({
      status: 'connected',
    });

    expect(parseCachedMock).toHaveBeenCalledTimes(1);
  });

  it('returns metadata-only status without selecting the repositories array', async () => {
    await insertIntegration(organization.id, user.id);
    const selectSpy = jest.spyOn(db, 'select');
    try {
      await expect(
        getBitbucketWorkspaceAccessTokenStatus(organization.id, {
          includeRepositoriesPreview: false,
        })
      ).resolves.toMatchObject({
        status: 'connected',
        repositoryCache: {
          status: 'available',
          repositories: [],
          syncedAt: CACHED_AT,
          totalCount: 1,
        },
      });

      assertNoRepositoryProjection(selectSpy.mock.calls);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('returns a SQL-sliced preview without populating the full-list LRU cache', async () => {
    const integration = await insertIntegration(organization.id, user.id);
    const repositories = Array.from({ length: 55 }, (_, index) => ({
      ...CACHED_REPOSITORY,
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      name: `repo-${index + 1}`,
      full_name: `acme/repo-${index + 1}`,
    }));
    await db
      .update(platform_integrations)
      .set({ repositories })
      .where(eq(platform_integrations.id, integration.id));

    const result = await getBitbucketWorkspaceAccessTokenStatus(organization.id, {
      includeRepositoriesPreview: true,
    });

    expect(result.repositoryCache).toMatchObject({
      status: 'available',
      syncedAt: CACHED_AT,
      totalCount: 55,
    });
    expect(result.repositoryCache.repositories).toHaveLength(50);
    expect(result.repositoryCache.repositories[0]?.fullName).toBe('acme/repo-1');
    expect(result.repositoryCache.repositories[49]?.fullName).toBe('acme/repo-50');
    expect(
      getCachedBitbucketRepositories(
        cacheKey({ integrationId: integration.id, repositoryCount: 55 })
      )
    ).toBeNull();
  });

  it('skips full repository-list parsing for an explicit forced refresh', async () => {
    const integration = await insertIntegration(organization.id, user.id);
    mockFetchBitbucketRepositoriesFromTokenService.mockResolvedValue({
      status: 'available',
      repositories: [REFRESHED_REPOSITORY],
    });

    await expect(
      refreshBitbucketWorkspaceAccessTokenRepositories({
        organizationId: organization.id,
        kiloUserId: user.id,
        expectedIntegrationId: integration.id,
        authority: 'member',
      })
    ).resolves.toMatchObject({
      status: 'available',
      repositories: [REFRESHED_REPOSITORY],
    });

    expect(parseCachedMock).not.toHaveBeenCalled();
  });

  it('skips full repository-list parsing for a member refresh', async () => {
    await insertIntegration(organization.id, user.id);
    mockFetchBitbucketRepositoriesFromTokenService.mockResolvedValue({
      status: 'available',
      repositories: [REFRESHED_REPOSITORY],
    });

    await expect(
      refreshBitbucketWorkspaceAccessTokenRepositoriesForMember({
        organizationId: organization.id,
        kiloUserId: user.id,
      })
    ).resolves.toMatchObject({
      status: 'available',
      repositories: [REFRESHED_REPOSITORY],
    });

    expect(parseCachedMock).not.toHaveBeenCalled();
  });

  it('canonicalizes the organization id for member refreshes without parsing the repository cache', async () => {
    await insertIntegration(organization.id, user.id);
    parseCachedMock.mockClear();
    mockFetchBitbucketRepositoriesFromTokenService.mockResolvedValue({
      status: 'available',
      repositories: [REFRESHED_REPOSITORY],
    });

    await expect(
      refreshBitbucketWorkspaceAccessTokenRepositoriesForMember({
        organizationId: organization.id.toUpperCase(),
        kiloUserId: user.id,
      })
    ).resolves.toMatchObject({
      status: 'available',
      repositories: [REFRESHED_REPOSITORY],
    });

    expect(parseCachedMock).not.toHaveBeenCalled();
  });

  it('rejects a mismatched forced refresh before parsing the repository cache', async () => {
    await insertIntegration(organization.id, user.id);
    parseCachedMock.mockClear();

    await expect(
      refreshBitbucketWorkspaceAccessTokenRepositories({
        organizationId: organization.id,
        kiloUserId: user.id,
        expectedIntegrationId: REFRESHED_REPOSITORY_UUID,
        authority: 'member',
      })
    ).resolves.toEqual({ status: 'invalid_request' });

    expect(parseCachedMock).not.toHaveBeenCalled();
    expect(mockFetchBitbucketRepositoriesFromTokenService).not.toHaveBeenCalled();
  });

  it.each([
    [
      'duplicate id',
      [
        { ...REFRESHED_REPOSITORY, fullName: 'acme/one' },
        { ...REFRESHED_REPOSITORY, fullName: 'acme/two' },
      ],
    ],
    [
      'duplicate full name',
      [
        { ...REFRESHED_REPOSITORY, id: '44444444-4444-4444-8444-444444444444' },
        { ...REFRESHED_REPOSITORY },
      ],
    ],
    ['mismatched workspace', [{ ...REFRESHED_REPOSITORY, workspaceUuid: REPOSITORY_UUID }]],
  ] as const)(
    'rejects provider repositories with %s as invalid_request',
    async (_label, repositories) => {
      const integration = await insertIntegration(organization.id, user.id);
      mockFetchBitbucketRepositoriesFromTokenService.mockResolvedValue({
        status: 'available',
        repositories: [...repositories],
      });

      await expect(
        refreshBitbucketWorkspaceAccessTokenRepositories({
          organizationId: organization.id,
          kiloUserId: user.id,
          expectedIntegrationId: integration.id,
          authority: 'member',
        })
      ).resolves.toEqual({ status: 'invalid_request' });

      const [unchanged] = await db
        .select({ repositories: platform_integrations.repositories })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, integration.id));
      expect(unchanged?.repositories).toEqual([CACHED_REPOSITORY]);
    }
  );

  it('never projects repositories on bounded parsed-cache hits', async () => {
    const integration = await insertIntegration(organization.id, user.id);
    setCachedBitbucketRepositories(cacheKey({ integrationId: integration.id }), parsedValue());
    const selectSpy = jest.spyOn(db, 'select');
    try {
      await expect(getBitbucketWorkspaceAccessTokenStatus(organization.id)).resolves.toMatchObject({
        repositoryCache: { status: 'available' },
      });
      await expect(
        readCachedBitbucketWorkspaceAccessTokenRepositories({
          organizationId: organization.id,
          expectedIntegrationId: integration.id,
        })
      ).resolves.toMatchObject({ status: 'available' });
      await expect(
        loadBitbucketWorkspaceAuthorizationSnapshot({
          organizationId: organization.id,
          userId: user.id,
          expectedWorkspaceSlug: 'acme',
        })
      ).resolves.toMatchObject({
        status: 'connected',
        repositories: { status: 'available' },
      });
      await expect(getBitbucketCodeReviewerReadiness(organization.id)).resolves.toMatchObject({
        ready: true,
      });

      assertNoRepositoryProjection(selectSpy.mock.calls);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('never projects repositories for invalidated integrations with a warm cache', async () => {
    const integration = await insertIntegration(organization.id, user.id);
    setCachedBitbucketRepositories(cacheKey({ integrationId: integration.id }), parsedValue());
    await db
      .update(platform_integrations)
      .set({
        auth_invalid_at: '2026-06-24T09:00:00.000Z',
        auth_invalid_reason: 'provider_rejected',
      })
      .where(eq(platform_integrations.id, integration.id));
    const selectSpy = jest.spyOn(db, 'select');
    try {
      await expect(getBitbucketWorkspaceAccessTokenStatus(organization.id)).resolves.toMatchObject({
        status: 'reconnect_required',
        repositoryCache: { status: 'available' },
      });

      assertNoRepositoryProjection(selectSpy.mock.calls);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('never projects repositories on slug-mismatch snapshots or mismatched integration reads', async () => {
    await insertIntegration(organization.id, user.id);
    const selectSpy = jest.spyOn(db, 'select');
    try {
      await expect(
        loadBitbucketWorkspaceAuthorizationSnapshot({
          organizationId: organization.id,
          userId: user.id,
          expectedWorkspaceSlug: 'other',
        })
      ).resolves.toMatchObject({ status: 'connected', repositories: null });
      await expect(
        readCachedBitbucketWorkspaceAccessTokenRepositories({
          organizationId: organization.id,
          expectedIntegrationId: REFRESHED_REPOSITORY_UUID,
        })
      ).resolves.toEqual({ status: 'invalid_request' });

      assertNoRepositoryProjection(selectSpy.mock.calls);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('never projects repositories for unusable integrations', async () => {
    await insertIntegration(organization.id, user.id);
    await db.delete(platform_access_token_credentials);
    const selectSpy = jest.spyOn(db, 'select');
    try {
      await expect(getBitbucketWorkspaceAccessTokenStatus(organization.id)).resolves.toMatchObject({
        status: 'reconnect_required',
      });
      await expect(getBitbucketCodeReviewerReadiness(organization.id)).resolves.toMatchObject({
        connected: false,
        ready: false,
      });
      assertNoRepositoryProjection(selectSpy.mock.calls);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('preserves the last successful cache when credentials are invalidated', async () => {
    const integration = await insertIntegration(organization.id, user.id);
    await db
      .update(platform_integrations)
      .set({
        auth_invalid_at: '2026-06-24T09:00:00.000Z',
        auth_invalid_reason: 'provider_rejected',
      })
      .where(eq(platform_integrations.id, integration.id));

    await expect(getBitbucketWorkspaceAccessTokenStatus(organization.id)).resolves.toMatchObject({
      status: 'reconnect_required',
      recoveryAction: 'replace_token',
      invalidatedAt: '2026-06-24T09:00:00.000Z',
      repositoryCache: {
        status: 'available',
        repositories: [expect.objectContaining({ id: REPOSITORY_UUID })],
        syncedAt: CACHED_AT,
      },
    });
  });

  it('never projects repositories for oversized stored lists', async () => {
    const integration = await insertIntegration(organization.id, user.id);
    const tooLong = Array.from({ length: 5001 }, (_, index) => ({
      ...CACHED_REPOSITORY,
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      full_name: `acme/repository-${index}`,
    }));
    await db
      .update(platform_integrations)
      .set({ repositories: tooLong })
      .where(eq(platform_integrations.id, integration.id));
    const selectSpy = jest.spyOn(db, 'select');
    try {
      await expect(getBitbucketWorkspaceAccessTokenStatus(organization.id)).resolves.toMatchObject({
        repositoryCache: { status: 'uninitialized' },
      });
      assertNoRepositoryProjection(selectSpy.mock.calls);
    } finally {
      selectSpy.mockRestore();
    }
  });
});
