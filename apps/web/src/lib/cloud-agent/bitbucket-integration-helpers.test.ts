jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: jest.fn(() => ({
      from: jest.fn(() => ({
        where: jest.fn(() => ({
          limit: jest.fn(async () => [{ integrationType: 'oauth' }]),
        })),
      })),
    })),
  },
}));

jest.mock('@/lib/integrations/platforms/bitbucket/oauth-integration', () => ({
  BitbucketOrganizationRepositoryListResultSchema: {},
}));

jest.mock('@/lib/integrations/platforms/bitbucket/repository-cache', () => ({
  listBitbucketRepositories: jest.fn(async () => ({ status: 'not_connected' })),
  scheduleBitbucketRepositoryCachePrime: jest.fn(),
}));

jest.mock('@/lib/integrations/platforms/bitbucket/workspace-access-token-repository-cache', () => ({
  readCachedBitbucketWorkspaceAccessTokenRepositories: jest.fn(),
  refreshBitbucketWorkspaceAccessTokenRepositoriesForMember: jest.fn(),
}));

import { listBitbucketRepositories } from '@/lib/integrations/platforms/bitbucket/repository-cache';
import { fetchBitbucketRepositoriesForOrganization } from './bitbucket-integration-helpers';

const ORG = '123e4567-e89b-12d3-a456-426614174030';

it('keeps the caller organization verbatim for the legacy token client', async () => {
  await expect(
    fetchBitbucketRepositoriesForOrganization(ORG.toUpperCase(), 'user-1', true)
  ).resolves.toEqual({ status: 'not_connected' });

  expect(listBitbucketRepositories).toHaveBeenCalledWith(
    expect.objectContaining({
      owner: { type: 'org', id: ORG.toUpperCase() },
      kiloUserId: 'user-1',
      forceRefresh: true,
    })
  );
});
