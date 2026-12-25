import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RefreshFeedback } from '@/components/integrations/BitbucketRepositoryCacheSection';
import { formatBitbucketWorkspaceAccessTokenRequiredPermissions } from '@kilocode/worker-utils/bitbucket-workspace-access-token';

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({}),
}));

jest.mock('@tanstack/react-query', () => ({
  useMutation: () => ({ mutate: jest.fn(), isPending: false }),
  useQueryClient: () => ({ setQueryData: jest.fn(), invalidateQueries: jest.fn() }),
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
