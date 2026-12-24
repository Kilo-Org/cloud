import { describe, expect, it } from '@jest/globals';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const mockQueryOptionsCalls: unknown[] = [];
const mockQueries: Array<{ queryKey: unknown[]; retry?: number }> = [];
let mockQueryResult: { data?: { version?: number }; isError: boolean } = { isError: false };

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    cliSessionsV2: {
      get: {
        queryOptions: (input: unknown) => {
          mockQueryOptionsCalls.push(input);
          return { queryKey: ['cliSessionsV2.get', input] };
        },
      },
    },
    cloudAgentNext: {
      getSessionMessagesPage: {
        queryOptions: () => {
          throw new Error('session history must not be queried');
        },
      },
    },
    organizations: {
      cloudAgentNext: {
        getSessionMessagesPage: {
          queryOptions: () => {
            throw new Error('organization session history must not be queried');
          },
        },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  skipToken: { skipToken: true },
  useQuery: (options: { queryKey: unknown[]; retry?: number }) => {
    mockQueries.push(options);
    return mockQueryResult;
  },
}));

import { skipToken } from '@tanstack/react-query';
import { useSessionSharing } from './useSessionSharing';

function renderSharing(props: Parameters<typeof useSessionSharing>[0]): string {
  function Probe() {
    return useSessionSharing(props) ?? 'enabled';
  }
  return renderToStaticMarkup(createElement(Probe));
}

describe('useSessionSharing', () => {
  it.each([
    { label: 'personal', organizationId: undefined },
    { label: 'organization', organizationId: 'org_synthetic' },
  ])('checks $label workspace sharing via cliSessionsV2.get metadata', ({ organizationId }) => {
    mockQueryOptionsCalls.length = 0;
    mockQueries.length = 0;
    mockQueryResult = { data: { version: 1 }, isError: false };

    expect(
      renderSharing({
        kiloSessionId: 'ses_synthetic',
        cloudAgentSessionId: 'workspace_synthetic',
        organizationId,
        enabled: true,
      })
    ).toBe('enabled');
    expect(mockQueryOptionsCalls).toEqual([{ session_id: 'ses_synthetic' }]);
    expect(mockQueries[0]).toEqual({
      queryKey: ['cliSessionsV2.get', { session_id: 'ses_synthetic' }],
      retry: 1,
    });
  });

  it('disables sharing for v2 sessions even when a refetch errors', () => {
    mockQueryResult = { data: { version: 2 }, isError: true };

    expect(
      renderSharing({
        kiloSessionId: 'ses_synthetic',
        cloudAgentSessionId: 'workspace_synthetic',
        enabled: true,
      })
    ).toBe('Sharing is not available for Kilo v2 sessions.');
  });

  it.each([
    {
      label: 'disabled',
      enabled: false,
      kiloSessionId: 'ses_synthetic',
      cloudAgentSessionId: 'workspace_synthetic',
    },
    {
      label: 'missing kilo session id',
      enabled: true,
      kiloSessionId: undefined,
      cloudAgentSessionId: 'workspace_synthetic',
    },
    {
      label: 'missing cloud session id',
      enabled: true,
      kiloSessionId: 'ses_synthetic',
      cloudAgentSessionId: undefined,
    },
    {
      label: 'non-workspace cloud session',
      enabled: true,
      kiloSessionId: 'ses_synthetic',
      cloudAgentSessionId: 'agent_synthetic',
    },
  ])('skips the query when $label', props => {
    mockQueryOptionsCalls.length = 0;
    mockQueries.length = 0;
    mockQueryResult = { isError: false };

    renderSharing({
      kiloSessionId: props.kiloSessionId,
      cloudAgentSessionId: props.cloudAgentSessionId,
      enabled: props.enabled,
    });
    expect(mockQueryOptionsCalls).toEqual([skipToken]);
    expect(mockQueries[0]?.queryKey).toEqual(['cliSessionsV2.get', skipToken]);
  });
});
