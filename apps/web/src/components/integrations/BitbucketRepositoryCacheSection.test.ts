import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  BitbucketRepositoryCacheSection,
  RefreshFeedback,
} from '@/components/integrations/BitbucketRepositoryCacheSection';
import { formatBitbucketWorkspaceAccessTokenRequiredPermissions } from '@kilocode/worker-utils/bitbucket-workspace-access-token';

const mockSetQueryData = jest.fn();
const mockInvalidateQueries = jest.fn();
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();
const mockListRepositoriesQueryOptions = jest.fn();
let mockRefreshOptions: { onSuccess?: (result: { status: string }) => void } | undefined;
let mockListRepositoriesResult: {
  data?: unknown;
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
} = {
  isPending: false,
  isError: false,
  isFetching: false,
};

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      bitbucket: {
        getStatus: {
          queryKey: ({ organizationId }: { organizationId: string }) => ['status', organizationId],
        },
        refreshRepositories: { mutationOptions: (options: unknown) => options },
        listRepositories: {
          queryOptions: (input: unknown, options?: unknown) => {
            mockListRepositoriesQueryOptions(input, options);
            return { queryKey: ['listRepositories', input] };
          },
          queryKey: (input: unknown) => ['listRepositories', input],
        },
      },
      cloudAgentNext: {
        listBitbucketRepositories: {
          queryKey: ({ organizationId }: { organizationId: string }) => [
            'repositories',
            organizationId,
          ],
        },
      },
      reviewAgent: {
        getBitbucketReadiness: {
          queryKey: ({ organizationId }: { organizationId: string }) => [
            'readiness',
            organizationId,
          ],
        },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useMutation: (options: { onSuccess?: (result: { status: string }) => void }) => {
    mockRefreshOptions = options;
    return { mutate: jest.fn(), isPending: false };
  },
  useQuery: () => mockListRepositoriesResult,
  useQueryClient: () => ({
    setQueryData: mockSetQueryData,
    invalidateQueries: mockInvalidateQueries,
  }),
}));

jest.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

jest.mock('@/components/shared/TimeAgo', () => ({
  TimeAgo: () => null,
}));

describe('BitbucketRepositoryCacheSection permission guidance', () => {
  it('derives the insufficient_permissions guidance from the shared scope contract', () => {
    const html = renderToStaticMarkup(
      React.createElement(RefreshFeedback, {
        state: 'insufficient_permissions',
        method: 'workspace_access_token',
      })
    );

    expect(html).toContain(
      `Workspace Access Token must include ${formatBitbucketWorkspaceAccessTokenRequiredPermissions()}.`
    );
    expect(html).toContain('Pull request Read');
  });

  it('formats the guidance for OAuth connections without changing the permission list', () => {
    const html = renderToStaticMarkup(
      React.createElement(RefreshFeedback, {
        state: 'insufficient_permissions',
        method: 'oauth',
      })
    );

    expect(html).toContain(
      `OAuth connection must include ${formatBitbucketWorkspaceAccessTokenRequiredPermissions()}.`
    );
  });
});

type CacheSectionStatus = Parameters<typeof BitbucketRepositoryCacheSection>[0]['status'];

function connectedStatus(repositoryCount = 1): CacheSectionStatus {
  return {
    status: 'connected',
    method: 'oauth',
    integrationId: 'integration-1',
    lastValidatedAt: null,
    canManage: true,
    repositoryCache: {
      status: 'available',
      repositoryCount,
      syncedAt: '2026-01-01T00:00:00.000Z',
    },
  } as unknown as CacheSectionStatus;
}

const availablePage = {
  status: 'available' as const,
  repositories: [{ id: 1, fullName: 'acme/cached-repo', private: true }],
  totalCount: 1,
  limit: 25,
  offset: 0,
  hasMore: false,
  syncedAt: '2026-01-01T00:00:00.000Z',
};

function renderCacheSection(repositoryCount = 1) {
  mockRefreshOptions = undefined;
  return renderToStaticMarkup(
    React.createElement(BitbucketRepositoryCacheSection, {
      organizationId: 'org-1',
      status: connectedStatus(repositoryCount),
    })
  );
}

describe('BitbucketRepositoryCacheSection refresh result caching', () => {
  beforeEach(() => {
    mockSetQueryData.mockClear();
    mockInvalidateQueries.mockClear();
    mockToastSuccess.mockClear();
    mockToastError.mockClear();
    mockListRepositoriesQueryOptions.mockClear();
    mockListRepositoriesResult = {
      data: availablePage,
      isPending: false,
      isError: false,
      isFetching: false,
    };
  });

  it('preserves cached repositories when Bitbucket is temporarily unavailable', () => {
    renderCacheSection();

    mockRefreshOptions?.onSuccess?.({ status: 'temporarily_unavailable' });

    expect(mockSetQueryData).not.toHaveBeenCalled();
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['status', 'org-1'] });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['readiness', 'org-1'] });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['listRepositories', { organizationId: 'org-1', integrationId: 'integration-1' }],
    });
  });

  it('writes the repositories cache and shows the success toast for available results', () => {
    renderCacheSection();

    mockRefreshOptions?.onSuccess?.({ status: 'available' });

    expect(mockSetQueryData).toHaveBeenCalledTimes(1);
    expect(mockToastSuccess).toHaveBeenCalledWith('Bitbucket repositories refreshed');
  });

  it('shows the total cache count and renders one page of repositories from the paginated procedure', () => {
    mockListRepositoriesResult = {
      data: {
        ...availablePage,
        totalCount: 60,
        hasMore: true,
        repositories: [{ id: 1, fullName: 'acme/page-one-repo', private: true }],
      },
      isPending: false,
      isError: false,
      isFetching: false,
    };

    const html = renderCacheSection(60);

    expect(html).toContain('Repository cache (60)');
    expect(html).toContain('acme/page-one-repo');
    expect(html).toContain('Showing 1–1 of 60');
    expect(html).toContain('Previous');
    expect(html).toContain('Next');
    expect(mockListRepositoriesQueryOptions).toHaveBeenCalledWith(
      {
        organizationId: 'org-1',
        integrationId: 'integration-1',
        limit: 25,
        offset: 0,
      },
      { enabled: true }
    );
  });
});
