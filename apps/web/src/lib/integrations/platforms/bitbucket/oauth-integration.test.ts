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
import { BITBUCKET_MAX_REPOSITORY_ITEMS } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { eq } from 'drizzle-orm';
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
let getBitbucketOAuthIntegrationStatus: GetBitbucketOAuthIntegrationStatus;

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
    ({ getBitbucketOAuthIntegrationStatus } = await import('./oauth-integration'));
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
        repositoryCount: 1,
        syncedAt: CACHED_AT,
      },
    });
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
    [
      'a malformed repository row',
      [{ ...CACHED_REPOSITORY, private: 'yes' as unknown as boolean }],
    ],
  ] as const)(
    'reports an uninitialized cache when cached repositories contain %s',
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
          repositoryCount: 0,
          syncedAt: null,
        },
      });
    }
  );

  it('reports an uninitialized cache when repositories were never synced', async () => {
    const integration = await insertActiveIntegration(user.id);
    await db
      .update(platform_integrations)
      .set({ repositories_synced_at: null })
      .where(eq(platform_integrations.id, integration.id));

    await expect(
      getBitbucketOAuthIntegrationStatus({ type: 'user', id: user.id }, true, user.id)
    ).resolves.toMatchObject({
      status: 'connected',
      repositoryCache: {
        status: 'uninitialized',
        repositoryCount: 0,
        syncedAt: null,
      },
    });
  });

  it('treats caches above the repository ceiling as uninitialized', async () => {
    const tooLong = Array.from({ length: BITBUCKET_MAX_REPOSITORY_ITEMS + 1 }, (_, index) => ({
      ...CACHED_REPOSITORY,
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      name: `repository-${index}`,
      full_name: `acme/repository-${index}`,
    }));
    await insertActiveIntegration(user.id, tooLong);

    await expect(
      getBitbucketOAuthIntegrationStatus({ type: 'user', id: user.id }, true, user.id)
    ).resolves.toMatchObject({
      status: 'connected',
      repositoryCache: {
        status: 'uninitialized',
        repositoryCount: 0,
        syncedAt: null,
      },
    });
  });
});
