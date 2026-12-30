import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  BitbucketRepositoryCacheSection,
  RefreshFeedback,
} from '@/components/integrations/BitbucketRepositoryCacheSection';
import { formatBitbucketWorkspaceAccessTokenRequiredPermissions } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { installLinkedom } from '@/tests/setup/installLinkedom';

const mockSetQueryData = jest.fn();
const mockInvalidateQueries = jest.fn();
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();
const mockListRepositoriesQueryOptions = jest.fn();
let mockUseQueryOptions: { queryKey?: readonly unknown[] } | undefined;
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
            return {
              queryKey: [
                ['organizations', 'bitbucket', 'listRepositories'],
                { input, type: 'query' },
              ],
            };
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
  useQuery: (options: { queryKey?: readonly unknown[] }) => {
    mockUseQueryOptions = options;
    return mockListRepositoriesResult;
  },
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

function connectedStatus(
  repositoryCount = 1,
  syncedAt = '2026-01-01T00:00:00.000Z'
): CacheSectionStatus {
  return {
    status: 'connected',
    method: 'oauth',
    integrationId: 'integration-1',
    lastValidatedAt: null,
    canManage: true,
    repositoryCache: {
      status: 'available',
      repositoryCount,
      syncedAt,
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

function renderCacheSection(repositoryCount = 1, status = connectedStatus(repositoryCount)) {
  mockRefreshOptions = undefined;
  return renderToStaticMarkup(
    React.createElement(BitbucketRepositoryCacheSection, {
      organizationId: 'org-1',
      status,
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
    mockUseQueryOptions = undefined;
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

  it('renders an uninitialized page response without pagination controls', () => {
    mockListRepositoriesResult = {
      data: {
        status: 'uninitialized',
        repositories: [],
        totalCount: 0,
        limit: 25,
        offset: 0,
        hasMore: false,
        syncedAt: null,
      },
      isPending: false,
      isError: false,
      isFetching: false,
    };

    const html = renderCacheSection(60);

    expect(html).toContain('The repository cache has not been initialized.');
    expect(html).not.toContain('Showing');
    expect(html).not.toContain('Next');
  });

  it('shows a zero range for an empty available page after paging forward', async () => {
    const dom = installLinkedom();
    const root = createRoot(dom.container);
    try {
      mockListRepositoriesResult = {
        data: {
          ...availablePage,
          totalCount: 60,
          hasMore: true,
        },
        isPending: false,
        isError: false,
        isFetching: false,
      };

      await act(async () => {
        root.render(
          React.createElement(BitbucketRepositoryCacheSection, {
            organizationId: 'org-1',
            status: connectedStatus(60),
          })
        );
      });
      expect(dom.container.textContent).toContain('Showing 1–1 of 60');

      mockListRepositoriesResult = {
        data: {
          ...availablePage,
          repositories: [],
          totalCount: 60,
          offset: 25,
          hasMore: false,
        },
        isPending: false,
        isError: false,
        isFetching: false,
      };
      const nextButton = Array.from(dom.container.querySelectorAll('button')).find(button =>
        button.textContent?.includes('Next')
      );
      expect(nextButton).toBeDefined();
      await act(async () => {
        nextButton?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
      });

      expect(dom.container.textContent).toContain('Showing 0–0 of 60');
      expect(dom.container.textContent).not.toContain('Showing 0–25');
      expect(mockListRepositoriesQueryOptions).toHaveBeenLastCalledWith(
        {
          organizationId: 'org-1',
          integrationId: 'integration-1',
          limit: 25,
          offset: 25,
        },
        { enabled: true }
      );
    } finally {
      await act(async () => root.unmount());
      dom.cleanup();
    }
  });

  it('keys paginated repository queries by the cache syncedAt', () => {
    renderCacheSection(60, connectedStatus(60, '2026-01-01T00:00:00.000Z'));
    const firstKey = mockUseQueryOptions?.queryKey;

    renderCacheSection(60, connectedStatus(60, '2026-01-02T00:00:00.000Z'));
    const secondKey = mockUseQueryOptions?.queryKey;

    expect(firstKey).toEqual([
      ['organizations', 'bitbucket', 'listRepositories'],
      {
        input: {
          organizationId: 'org-1',
          integrationId: 'integration-1',
          limit: 25,
          offset: 0,
        },
        type: 'query',
        cacheSyncedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    expect(secondKey).toEqual([
      ['organizations', 'bitbucket', 'listRepositories'],
      {
        input: {
          organizationId: 'org-1',
          integrationId: 'integration-1',
          limit: 25,
          offset: 0,
        },
        type: 'query',
        cacheSyncedAt: '2026-01-02T00:00:00.000Z',
      },
    ]);
    expect(firstKey).not.toEqual(secondKey);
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
