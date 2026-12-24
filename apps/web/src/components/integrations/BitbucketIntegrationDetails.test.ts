import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildConnectedWorkspaceAccessTokenStatus } from '@/components/integrations/BitbucketConnectSetup';
import type * as BitbucketConnectSetupModule from '@/components/integrations/BitbucketConnectSetup';
import { RefreshFeedback } from '@/components/integrations/BitbucketRepositoryCacheSection';
import {
  BitbucketAdditionalPermissionsWarning,
  getRecoveryGuidance,
} from '@/components/integrations/BitbucketConnectedManagement';
import {
  BitbucketConnectionRedirectNotice,
  BitbucketIntegrationDetails,
  getBitbucketConnectionErrorMessage,
} from '@/components/integrations/BitbucketIntegrationDetails';
import { getBitbucketIntegrationControlsDescription } from '@/components/integrations/BitbucketIntegrationControls';
import {
  accountQueryRetryDelay,
  retryTransientAccountQuery,
} from '@/components/profile/account-query-retry';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockGetStatusQueryOptions = jest.fn(
  (_input: { organizationId: string }, _options?: unknown) => ({})
);
const mockUseQuery = jest.fn();
const mockButtons: Array<{
  children?: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
}> = [];

jest.mock('@/components/auth/BitbucketLogo', () => ({
  BitbucketLogo: () =>
    jest.requireActual<typeof React>('react').createElement('svg', {
      'data-logo': 'bitbucket',
    }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      bitbucket: {
        getStatus: { queryOptions: mockGetStatusQueryOptions, queryKey: () => [] },
        connect: { mutationOptions: () => ({}) },
      },
      cloudAgentNext: {
        listBitbucketRepositories: { queryKey: () => [] },
      },
      reviewAgent: {
        getBitbucketReadiness: { queryKey: () => [] },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useMutation: () => ({ mutate: jest.fn(), reset: jest.fn(), isPending: false }),
  useQueryClient: () => ({ setQueryData: jest.fn(), invalidateQueries: jest.fn() }),
}));

jest.mock('@/components/integrations/BitbucketConnectSetup', () => ({
  ...jest.requireActual('@/components/integrations/BitbucketConnectSetup'),
  BitbucketConnectSetup: (props: { canManage: boolean }) =>
    jest.requireActual<typeof React>('react').createElement('div', {
      'data-view': 'connect',
      'data-can-manage': String(props.canManage),
    }),
}));

jest.mock('@/components/integrations/BitbucketConnectedManagement', () => ({
  ...jest.requireActual('@/components/integrations/BitbucketConnectedManagement'),
  BitbucketConnectedManagement: (props: { status: { integrationId: string } }) =>
    jest.requireActual<typeof React>('react').createElement('div', {
      'data-view': 'connected',
      'data-integration-id': props.status.integrationId,
    }),
}));

jest.mock('@/components/ui/button', () => ({
  Button: (props: { children?: React.ReactNode; onClick?: () => void; disabled?: boolean }) => {
    mockButtons.push(props);
    return jest
      .requireActual<typeof React>('react')
      .createElement('button', { type: 'button' }, props.children);
  },
}));

describe('Bitbucket integration UI state', () => {
  it('builds connected status from a successful Workspace Access Token mutation', () => {
    expect(
      buildConnectedWorkspaceAccessTokenStatus(
        {
          integrationId: '33333333-3333-4333-8333-333333333333',
          workspace: {
            uuid: '11111111-1111-4111-8111-111111111111',
            slug: 'acme',
            displayName: 'Acme Workspace',
          },
          credentialVersion: 1,
          repositoryCount: 1,
          validatedAt: '2026-06-24T08:00:00.000Z',
          unexpectedScopes: [],
        },
        true
      )
    ).toEqual({
      status: 'connected',
      recoveryAction: null,
      method: 'workspace_access_token',
      integrationId: '33333333-3333-4333-8333-333333333333',
      integrationStatus: 'active',
      workspace: {
        uuid: '11111111-1111-4111-8111-111111111111',
        slug: 'acme',
        displayName: 'Acme Workspace',
      },
      invalidatedAt: null,
      invalidationReason: null,
      lastValidatedAt: '2026-06-24T08:00:00.000Z',
      unexpectedScopes: [],
      repositoryCache: {
        status: 'uninitialized',
        repositories: [],
        syncedAt: null,
      },
      canManage: true,
    });
  });

  it('derives connect setup permissions from the shared token scope contract', () => {
    const { BitbucketConnectSetup } = jest.requireActual<typeof BitbucketConnectSetupModule>(
      '@/components/integrations/BitbucketConnectSetup'
    );
    const html = renderToStaticMarkup(
      createElement(BitbucketConnectSetup, {
        organizationId: 'org-1',
        canManage: true,
        statusRefetchFailed: false,
      })
    );

    for (const permission of [
      'Account Read',
      'Repository Read',
      'Repository Write',
      'Pull request Read',
      'Webhooks Read and Write',
    ]) {
      expect(html).toContain(`<li>${permission}</li>`);
    }
  });

  it('lists every required permission in insufficient_permissions refresh feedback', () => {
    for (const method of ['oauth', 'workspace_access_token'] as const) {
      const html = renderToStaticMarkup(
        createElement(RefreshFeedback, { state: 'insufficient_permissions', method })
      );

      expect(html).toContain(
        'must include Account Read, Repository Read, Repository Write, Pull request Read, and Webhooks Read and Write.'
      );
    }
  });

  it('warns without rejecting a token that has additional permissions', () => {
    const html = renderToStaticMarkup(
      createElement(BitbucketAdditionalPermissionsWarning, {
        scopes: ['pipeline:write', 'repository:admin'],
      })
    );

    expect(html).toContain('Token has additional permissions');
    expect(html).toContain('pipeline:write');
    expect(html).toContain('repository:admin');
    expect(html).not.toContain('</code>. Cloud Agent');
  });

  it('omits redundant integration controls guidance for OAuth connections', () => {
    expect(getBitbucketIntegrationControlsDescription('oauth', null)).toBeNull();
  });

  it('instructs token replacement only when recovery permits rotation', () => {
    expect(
      getRecoveryGuidance('workspace_access_token', 'replace_token', 'provider_rejected', true)
    ).toContain('Replace the token');
    expect(
      getRecoveryGuidance(
        'workspace_access_token',
        'disconnect_and_connect',
        'provider_rejected',
        true
      )
    ).toContain('Disconnect Bitbucket from Kilo, then connect the workspace again');
    expect(
      getRecoveryGuidance(
        'workspace_access_token',
        'disconnect_and_connect',
        'provider_rejected',
        true
      )
    ).not.toContain('Replace the token');
  });

  it('shows a visible message when Bitbucket OAuth authorization is cancelled', () => {
    expect(getBitbucketConnectionErrorMessage('authorization_cancelled')).toBe(
      'Bitbucket authorization was cancelled. No changes were made. Start OAuth again when you are ready.'
    );

    const html = renderToStaticMarkup(
      createElement(BitbucketConnectionRedirectNotice, { error: 'authorization_cancelled' })
    );

    expect(html).toContain('Bitbucket OAuth was cancelled');
    expect(html).toContain('No changes were made');
  });

  describe('status query states', () => {
    beforeEach(() => {
      mockUseQuery.mockReset();
      mockGetStatusQueryOptions.mockClear();
      mockButtons.length = 0;
    });

    const renderDetails = () =>
      renderToStaticMarkup(createElement(BitbucketIntegrationDetails, { organizationId: 'org-1' }));

    it('queries status unbatched with bounded transient retries', () => {
      mockUseQuery.mockReturnValue({
        isPending: false,
        isError: false,
        data: { integrationId: null, canManage: true },
        refetch: jest.fn(),
      });

      renderDetails();

      expect(mockGetStatusQueryOptions).toHaveBeenCalledWith(
        { organizationId: 'org-1' },
        {
          trpc: { context: { skipBatch: true } },
          retry: retryTransientAccountQuery,
          retryDelay: accountQueryRetryDelay,
        }
      );
    });

    it('renders the loading state while a pending query is not yet fetching', () => {
      mockUseQuery.mockReturnValue({
        isPending: true,
        isFetching: false,
        isLoading: false,
        isError: false,
        data: undefined,
        refetch: jest.fn(),
      });

      const html = renderDetails();

      expect(html).toContain('data-slot="skeleton"');
      expect(html).not.toContain('Bitbucket status is unavailable');
    });

    it('renders the error state with a retry action when the status query fails', () => {
      const refetch = jest.fn();
      mockUseQuery.mockReturnValue({
        isPending: false,
        isFetching: false,
        isLoading: false,
        isError: true,
        data: undefined,
        refetch,
      });

      const html = renderDetails();

      expect(html).toContain('Bitbucket status is unavailable');
      const retryButton = mockButtons.find(button =>
        renderToStaticMarkup(createElement(React.Fragment, null, button.children)).includes(
          'Try again'
        )
      );
      expect(retryButton).toBeDefined();
      retryButton?.onClick?.();
      expect(refetch).toHaveBeenCalledTimes(1);
    });

    it('disables the retry action while the failed status query is refetching', () => {
      const refetch = jest.fn();
      mockUseQuery.mockReturnValue({
        isPending: false,
        isFetching: true,
        isLoading: false,
        isError: true,
        data: undefined,
        refetch,
      });

      const html = renderDetails();

      expect(html).toContain('Bitbucket status is unavailable');
      expect(html).toContain('Trying again...');
      const retryButton = mockButtons.find(button =>
        renderToStaticMarkup(createElement(React.Fragment, null, button.children)).includes(
          'Trying again...'
        )
      );
      expect(retryButton?.disabled).toBe(true);
    });

    it('renders connect setup when no integration is connected', () => {
      mockUseQuery.mockReturnValue({
        isPending: false,
        isError: false,
        data: { integrationId: null, canManage: true },
        refetch: jest.fn(),
      });

      const html = renderDetails();

      expect(html).toContain('data-view="connect"');
      expect(html).toContain('data-can-manage="true"');
      expect(html).not.toContain('Bitbucket status is unavailable');
    });

    it('renders connected management when an integration is connected', () => {
      mockUseQuery.mockReturnValue({
        isPending: false,
        isError: false,
        data: { integrationId: 'integration-1', canManage: true },
        refetch: jest.fn(),
      });

      const html = renderDetails();

      expect(html).toContain('data-view="connected"');
      expect(html).toContain('data-integration-id="integration-1"');
    });

    it('keeps rendered details when a background refetch fails after data loaded', () => {
      mockUseQuery.mockReturnValue({
        isPending: false,
        isError: true,
        isRefetchError: true,
        data: { integrationId: 'integration-1', canManage: true },
        refetch: jest.fn(),
      });

      const html = renderDetails();

      expect(html).toContain('data-view="connected"');
      expect(html).toContain('data-integration-id="integration-1"');
      expect(html).not.toContain('Bitbucket status is unavailable');
    });
  });

  it('falls back to the connection message for a code outside the map', () => {
    for (const code of ['unknown_code', '__proto__', 'constructor', 'toString']) {
      expect(getBitbucketConnectionErrorMessage(code)).toBe(
        'Bitbucket could not be connected. Try OAuth again.'
      );
    }

    const html = renderToStaticMarkup(
      createElement(BitbucketConnectionRedirectNotice, { error: '__proto__' })
    );

    expect(html).toContain('Could not connect Bitbucket');
    expect(html).toContain('Bitbucket could not be connected. Try OAuth again.');
  });
});
