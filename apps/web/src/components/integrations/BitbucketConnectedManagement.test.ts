import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BitbucketConnectedManagement } from '@/components/integrations/BitbucketConnectedManagement';

jest.mock('@/components/auth/BitbucketLogo', () => ({
  BitbucketLogo: () => null,
}));

jest.mock('@/components/integrations/BitbucketIntegrationControls', () => ({
  BitbucketIntegrationControls: () => null,
}));

jest.mock('@/components/integrations/BitbucketRepositoryCacheSection', () => ({
  BitbucketRepositoryCacheSection: () => null,
}));

const mockInvalidateQueries = jest.fn();
let mockSelectWorkspaceOptions: { onSuccess?: () => void } | undefined;

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      bitbucket: {
        getStatus: { queryKey: () => ['status'] },
        listCachedRepositories: { queryKey: () => ['cachedRepositories'] },
        selectWorkspace: { mutationOptions: (options: unknown) => options },
      },
      cloudAgentNext: {
        listBitbucketRepositories: { queryKey: () => ['repositories'] },
      },
      reviewAgent: {
        getBitbucketReadiness: { queryKey: () => ['readiness'] },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useMutation: (options: { onSuccess?: () => void }) => {
    mockSelectWorkspaceOptions = options;
    return { mutate: jest.fn(), reset: jest.fn(), isPending: false };
  },
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));

type ManagedStatus = Parameters<typeof BitbucketConnectedManagement>[0]['status'];

function workspaceSelectionStatus(overrides: Record<string, unknown> = {}): ManagedStatus {
  return {
    status: 'workspace_selection_required',
    method: 'oauth',
    integrationId: 'integration-1',
    integrationStatus: 'pending',
    recoveryAction: null,
    workspace: null,
    invalidatedAt: null,
    invalidationReason: null,
    expiresAt: null,
    lastValidatedAt: null,
    repositoryCache: { status: 'uninitialized', repositories: [], syncedAt: null },
    authorizingNickname: null,
    availableWorkspaces: [],
    canSelectWorkspace: false,
    canManage: true,
    ...overrides,
  } as unknown as ManagedStatus;
}

function renderManagement(status: ManagedStatus) {
  return renderToStaticMarkup(
    React.createElement(BitbucketConnectedManagement, {
      organizationId: 'org-1',
      status,
      statusRefetchFailed: false,
    })
  );
}

describe('BitbucketConnectedManagement workspace selection', () => {
  beforeEach(() => {
    mockInvalidateQueries.mockClear();
    mockSelectWorkspaceOptions = undefined;
  });
  it('tells other managers another user must choose the workspace', () => {
    const html = renderManagement(workspaceSelectionStatus());

    expect(html).toContain('Workspace selection is waiting on another user');
    expect(html).toContain('Only the user who connected Bitbucket can choose the workspace');
    expect(html).not.toContain('No Bitbucket workspaces available');
    expect(html).not.toContain('Disconnect Bitbucket, then connect OAuth again');
  });

  it('shows workspace choices to the manager who connected Bitbucket', () => {
    const html = renderManagement(
      workspaceSelectionStatus({
        authorizingNickname: 'bucket-admin',
        availableWorkspaces: [
          {
            uuid: '11111111-1111-4111-8111-111111111111',
            slug: 'acme',
            name: 'Acme Workspace',
          },
        ],
        canSelectWorkspace: true,
      })
    );

    expect(html).toContain('Choose workspace');
    expect(html).toContain('Acme Workspace');
    expect(html).toContain('acme');
    expect(html).not.toContain('Workspace selection is waiting on another user');
  });

  it('keeps the empty-workspace guidance when the selecting manager has no candidates', () => {
    const html = renderManagement(workspaceSelectionStatus({ canSelectWorkspace: true }));

    expect(html).toContain('No Bitbucket workspaces available');
    expect(html).toContain('Disconnect Bitbucket, then connect OAuth again');
  });

  it('invalidates status, repository-list, readiness, and cached repository queries after workspace selection', () => {
    renderManagement(
      workspaceSelectionStatus({
        authorizingNickname: 'bucket-admin',
        availableWorkspaces: [
          {
            uuid: '11111111-1111-4111-8111-111111111111',
            slug: 'acme',
            name: 'Acme Workspace',
          },
        ],
        canSelectWorkspace: true,
      })
    );

    mockSelectWorkspaceOptions?.onSuccess?.();

    expect(mockInvalidateQueries).toHaveBeenCalledTimes(4);
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['status'] });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['repositories'] });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['readiness'] });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['cachedRepositories'] });
  });
});
