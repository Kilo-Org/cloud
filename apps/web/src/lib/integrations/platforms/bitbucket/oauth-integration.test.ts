/* eslint-disable drizzle/enforce-delete-with-where */
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import type { User } from '@kilocode/db/schema';
import {
  kilocode_users,
  platform_integrations,
  platform_oauth_credentials,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type * as OAuthIntegrationModule from './oauth-integration';

const WORKSPACE = {
  uuid: '00000000-0000-4000-8000-000000000001',
  slug: 'acme',
  name: 'Acme',
};
const CACHED_AT = '2026-06-23T08:00:00.000Z';
const CACHED_REPOSITORY = {
  id: '00000000-0000-4000-8000-000000000002',
  name: 'widgets',
  full_name: 'acme/widgets',
  private: true,
  default_branch: 'main',
};

type GetBitbucketOAuthIntegrationStatus =
  typeof OAuthIntegrationModule.getBitbucketOAuthIntegrationStatus;
type ListCachedBitbucketOAuthRepositories =
  typeof OAuthIntegrationModule.listCachedBitbucketOAuthRepositories;
let getBitbucketOAuthIntegrationStatus: GetBitbucketOAuthIntegrationStatus;
let listCachedBitbucketOAuthRepositories: ListCachedBitbucketOAuthRepositories;

async function insertActiveIntegration(
  userId: string,
  repositories: Array<typeof CACHED_REPOSITORY> = [CACHED_REPOSITORY]
) {
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_user_id: userId,
      owned_by_organization_id: null,
      created_by_user_id: userId,
      platform: 'bitbucket',
      integration_type: 'oauth',
      platform_installation_id: WORKSPACE.uuid,
      platform_account_id: WORKSPACE.uuid,
      platform_account_login: WORKSPACE.slug,
      scopes: ['account', 'email', 'pullrequest', 'repository', 'repository:write', 'webhook'],
      repository_access: 'all',
      repositories,
      repositories_synced_at: CACHED_AT,
      integration_status: 'active',
      metadata: { state: 'active', workspace: WORKSPACE },
    })
    .returning();
  if (!integration) throw new Error('Expected Bitbucket integration');
  await db.insert(platform_oauth_credentials).values({
    platform_integration_id: integration.id,
    authorized_by_user_id: userId,
    provider_subject_id: '00000000-0000-4000-8000-000000000003',
    provider_subject_login: 'bucket-user',
    access_token_encrypted: 'access-envelope',
    access_token_expires_at: '2030-01-01T00:00:00.000Z',
    refresh_token_encrypted: 'refresh-envelope',
  });
  return integration;
}

describe('getBitbucketOAuthIntegrationStatus repository cache', () => {
  let user: User;

  beforeAll(async () => {
    ({ getBitbucketOAuthIntegrationStatus, listCachedBitbucketOAuthRepositories } =
      await import('./oauth-integration'));
    user = await insertTestUser();
  });

  afterEach(async () => {
    await db.delete(platform_oauth_credentials);
    await db.delete(platform_integrations);
  });

  afterAll(async () => {
    await db.delete(kilocode_users);
  });

  it('projects cached repositories for the active workspace', async () => {
    await insertActiveIntegration(user.id);

    await expect(
      getBitbucketOAuthIntegrationStatus({ type: 'user', id: user.id }, true, user.id)
    ).resolves.toMatchObject({
      status: 'connected',
      integrationStatus: 'active',
      workspace: {
        uuid: WORKSPACE.uuid,
        slug: WORKSPACE.slug,
        displayName: WORKSPACE.name,
      },
      authorizingNickname: 'bucket-user',
      repositoryCache: {
        status: 'available',
        repositories: [
          {
            id: CACHED_REPOSITORY.id,
            workspaceUuid: WORKSPACE.uuid,
            name: CACHED_REPOSITORY.name,
            fullName: CACHED_REPOSITORY.full_name,
            private: true,
            defaultBranch: 'main',
          },
        ],
        syncedAt: CACHED_AT,
      },
    });
  });

  it('returns metadata-only status and a bounded preview for an active workspace', async () => {
    const repositories = Array.from({ length: 55 }, (_, index) => ({
      ...CACHED_REPOSITORY,
      id: `00000000-0000-4000-8000-${String(index + 100).padStart(12, '0')}`,
      name: `repo-${index + 1}`,
      full_name: `acme/repo-${index + 1}`,
    }));
    await insertActiveIntegration(user.id, repositories);

    await expect(
      getBitbucketOAuthIntegrationStatus({ type: 'user', id: user.id }, true, user.id, {
        includeRepositoriesPreview: false,
      })
    ).resolves.toMatchObject({
      repositoryCache: {
        status: 'available',
        repositories: [],
        syncedAt: CACHED_AT,
        totalCount: 55,
      },
    });

    const preview = await getBitbucketOAuthIntegrationStatus(
      { type: 'user', id: user.id },
      true,
      user.id,
      { includeRepositoriesPreview: true }
    );
    expect(preview?.repositoryCache).toMatchObject({
      status: 'available',
      syncedAt: CACHED_AT,
      totalCount: 55,
    });
    if (preview?.repositoryCache.status !== 'available') throw new Error('expected available');
    expect(preview.repositoryCache.repositories).toHaveLength(50);
    expect(preview.repositoryCache.repositories[0]?.fullName).toBe('acme/repo-1');
    expect(preview.repositoryCache.repositories[49]?.fullName).toBe('acme/repo-50');
  });

  it('pages cached repositories with deterministic offset cursors', async () => {
    const repositories = Array.from({ length: 55 }, (_, index) => ({
      ...CACHED_REPOSITORY,
      id: `00000000-0000-4000-8000-${String(index + 100).padStart(12, '0')}`,
      name: `repo-${index + 1}`,
      full_name: `acme/repo-${index + 1}`,
    }));
    await insertActiveIntegration(user.id, repositories);

    const first = await listCachedBitbucketOAuthRepositories({
      owner: { type: 'user', id: user.id },
      limit: 25,
    });
    if (first.status !== 'available') throw new Error('expected available page');
    expect(first.repositories).toHaveLength(25);
    expect(first.repositories[0]?.fullName).toBe('acme/repo-1');
    expect(first.totalCount).toBe(55);
    expect(first.nextCursor).toBe(25);

    const second = await listCachedBitbucketOAuthRepositories({
      owner: { type: 'user', id: user.id },
      cursor: first.nextCursor ?? 0,
      limit: 25,
    });
    if (second.status !== 'available') throw new Error('expected available page');
    expect(second.repositories[0]?.fullName).toBe('acme/repo-26');
    expect(second.nextCursor).toBe(50);

    const last = await listCachedBitbucketOAuthRepositories({
      owner: { type: 'user', id: user.id },
      cursor: second.nextCursor ?? 0,
      limit: 25,
    });
    if (last.status !== 'available') throw new Error('expected available page');
    expect(last.repositories).toHaveLength(5);
    expect(last.repositories[4]?.fullName).toBe('acme/repo-55');
    expect(last.nextCursor).toBeNull();
  });

  it.each([
    ['a cross-workspace repository', [{ ...CACHED_REPOSITORY, full_name: 'other/widgets' }]],
    [
      'a duplicate repository id',
      [
        { ...CACHED_REPOSITORY },
        { ...CACHED_REPOSITORY, name: 'gadgets', full_name: 'acme/gadgets' },
      ],
    ],
    [
      'a duplicate repository full name',
      [
        { ...CACHED_REPOSITORY },
        {
          ...CACHED_REPOSITORY,
          id: '00000000-0000-4000-8000-000000000004',
          name: 'gadgets',
        },
      ],
    ],
  ] as const)(
    'falls back to an uninitialized cache when cached repositories contain %s',
    async (_label, repositories) => {
      await insertActiveIntegration(user.id, [...repositories]);

      await expect(
        getBitbucketOAuthIntegrationStatus({ type: 'user', id: user.id }, true, user.id)
      ).resolves.toMatchObject({
        status: 'connected',
        integrationStatus: 'active',
        workspace: {
          uuid: WORKSPACE.uuid,
          slug: WORKSPACE.slug,
          displayName: WORKSPACE.name,
        },
        authorizingNickname: 'bucket-user',
        repositoryCache: {
          status: 'uninitialized',
          repositories: [],
          syncedAt: null,
        },
      });
    }
  );
});
