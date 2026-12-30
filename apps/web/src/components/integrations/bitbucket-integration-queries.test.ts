import {
  getBitbucketIntegrationQueryKeys,
  invalidateBitbucketIntegrationQueries,
} from '@/components/integrations/bitbucket-integration-queries';

function mockTrpc() {
  return {
    organizations: {
      bitbucket: {
        getStatus: {
          queryKey: jest.fn(({ organizationId }: { organizationId: string }) => [
            'organizations',
            organizationId,
            'bitbucket',
            'getStatus',
          ]),
        },
        listCachedRepositories: {
          pathKey: jest.fn(() => ['organizations', 'bitbucket', 'listCachedRepositories']),
        },
      },
      cloudAgentNext: {
        listBitbucketRepositories: {
          queryKey: jest.fn(({ organizationId }: { organizationId: string }) => [
            'organizations',
            organizationId,
            'cloudAgentNext',
            'listBitbucketRepositories',
          ]),
        },
      },
      reviewAgent: {
        getBitbucketReadiness: {
          queryKey: jest.fn(({ organizationId }: { organizationId: string }) => [
            'organizations',
            organizationId,
            'reviewAgent',
            'getBitbucketReadiness',
          ]),
        },
      },
    },
  };
}

describe('bitbucket integration queries', () => {
  it('builds organization-scoped status, repository-list, cached-repository, and readiness keys', () => {
    const trpc = mockTrpc();
    const keys = getBitbucketIntegrationQueryKeys(
      trpc as unknown as Parameters<typeof getBitbucketIntegrationQueryKeys>[0],
      'org-1'
    );

    expect(keys).toEqual({
      status: ['organizations', 'org-1', 'bitbucket', 'getStatus'],
      repositories: ['organizations', 'org-1', 'cloudAgentNext', 'listBitbucketRepositories'],
      cachedRepositories: ['organizations', 'bitbucket', 'listCachedRepositories'],
      readiness: ['organizations', 'org-1', 'reviewAgent', 'getBitbucketReadiness'],
    });
    expect(trpc.organizations.bitbucket.getStatus.queryKey).toHaveBeenCalledWith({
      organizationId: 'org-1',
      includeRepositoriesPreview: false,
    });
  });

  it('invalidates status, repository-list, cached-repository, and readiness keys by default', async () => {
    const trpc = mockTrpc();
    const keys = getBitbucketIntegrationQueryKeys(
      trpc as unknown as Parameters<typeof getBitbucketIntegrationQueryKeys>[0],
      'org-1'
    );
    const invalidateQueries = jest.fn(() => Promise.resolve());

    await invalidateBitbucketIntegrationQueries({ invalidateQueries }, keys);

    expect(invalidateQueries).toHaveBeenCalledTimes(4);
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: keys.status });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: keys.repositories });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: keys.cachedRepositories });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: keys.readiness });
  });

  it('supports invalidating only status, cached repositories, and readiness for repository refresh', async () => {
    const trpc = mockTrpc();
    const keys = getBitbucketIntegrationQueryKeys(
      trpc as unknown as Parameters<typeof getBitbucketIntegrationQueryKeys>[0],
      'org-1'
    );
    const invalidateQueries = jest.fn(() => Promise.resolve());

    await invalidateBitbucketIntegrationQueries({ invalidateQueries }, keys, [
      'status',
      'cachedRepositories',
      'readiness',
    ]);

    expect(invalidateQueries).toHaveBeenCalledTimes(3);
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: keys.status });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: keys.cachedRepositories });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: keys.readiness });
  });
});
