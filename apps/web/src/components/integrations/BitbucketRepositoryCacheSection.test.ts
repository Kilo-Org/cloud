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
let mockRefreshOptions: { onSuccess?: (result: { status: string }) => void } | undefined;

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      bitbucket: {
        getStatus: {
          queryKey: ({ organizationId }: { organizationId: string }) => ['status', organizationId],
        },
        refreshRepositories: { mutationOptions: (options: unknown) => options },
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

function connectedStatus(): CacheSectionStatus {
  return {
    status: 'connected',
    method: 'oauth',
    integrationId: 'integration-1',
    lastValidatedAt: null,
    canManage: true,
    repositoryCache: {
      status: 'available',
      repositories: [{ id: 1, fullName: 'acme/cached-repo', private: true }],
      syncedAt: '2026-01-01T00:00:00.000Z',
    },
  } as unknown as CacheSectionStatus;
}

function renderCacheSection() {
  mockRefreshOptions = undefined;
  renderToStaticMarkup(
    React.createElement(BitbucketRepositoryCacheSection, {
      organizationId: 'org-1',
      status: connectedStatus(),
    })
  );
}

describe('BitbucketRepositoryCacheSection refresh result caching', () => {
  beforeEach(() => {
    mockSetQueryData.mockClear();
    mockInvalidateQueries.mockClear();
    mockToastSuccess.mockClear();
    mockToastError.mockClear();
  });

  it('preserves cached repositories when Bitbucket is temporarily unavailable', () => {
    renderCacheSection();

    mockRefreshOptions?.onSuccess?.({ status: 'temporarily_unavailable' });

    expect(mockSetQueryData).not.toHaveBeenCalled();
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['status', 'org-1'] });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['readiness', 'org-1'] });
  });

  it('writes the repositories cache and shows the success toast for available results', () => {
    renderCacheSection();

    mockRefreshOptions?.onSuccess?.({ status: 'available' });

    expect(mockSetQueryData).toHaveBeenCalledTimes(1);
    expect(mockToastSuccess).toHaveBeenCalledWith('Bitbucket repositories refreshed');
  });
});
