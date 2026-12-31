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
          queryKey: jest.fn(
            ({
              organizationId,
              offset,
              limit,
            }: {
              organizationId: string;
              offset?: number;
              limit?: number;
            }) => [
              'organizations',
              organizationId,
              'bitbucket',
              'listCachedRepositories',
              ...(offset === undefined ? [] : [offset]),
              ...(limit === undefined ? [] : [limit]),
            ]
          ),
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
  it('builds organization-scoped status, repository-list, and readiness keys', () => {
    const trpc = mockTrpc();
    const keys = getBitbucketIntegrationQueryKeys(
      trpc as unknown as Parameters<typeof getBitbucketIntegrationQueryKeys>[0],
      'org-1'
    );

    expect(keys).toEqual({
      status: ['organizations', 'org-1', 'bitbucket', 'getStatus'],
      cachedRepositories: ['organizations', 'org-1', 'bitbucket', 'listCachedRepositories'],
      repositories: ['organizations', 'org-1', 'cloudAgentNext', 'listBitbucketRepositories'],
      readiness: ['organizations', 'org-1', 'reviewAgent', 'getBitbucketReadiness'],
    });
    expect(trpc.organizations.bitbucket.getStatus.queryKey).toHaveBeenCalledWith({
      organizationId: 'org-1',
      includeRepositories: false,
    });
    expect(trpc.organizations.bitbucket.listCachedRepositories.queryKey).toHaveBeenCalledWith({
      organizationId: 'org-1',
    });
  });

  it('invalidates status, repository-list, readiness, and cached repository pages by default', async () => {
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
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: keys.readiness });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: keys.cachedRepositories });
  });

  it('supports invalidating status, readiness, and cached pages for repository refresh', async () => {
    const trpc = mockTrpc();
    const keys = getBitbucketIntegrationQueryKeys(
      trpc as unknown as Parameters<typeof getBitbucketIntegrationQueryKeys>[0],
      'org-1'
    );
    const invalidateQueries = jest.fn(() => Promise.resolve());

    await invalidateBitbucketIntegrationQueries({ invalidateQueries }, keys, [
      'status',
      'readiness',
      'cachedRepositories',
    ]);

    expect(invalidateQueries).toHaveBeenCalledTimes(3);
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: keys.status });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: keys.readiness });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: keys.cachedRepositories });
  });
});
