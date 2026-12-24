import { describe, expect, it } from '@jest/globals';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const mockMetadataInputs: unknown[] = [];
const mockHistoryInputs: unknown[] = [];
const mockQueries: Array<{ queryKey: unknown[]; retry?: number }> = [];
let mockSessionResult: { data?: { version?: number }; isError: boolean } = { isError: false };
let mockHistoryResult: {
  data?: { source?: { version: 'v1' | 'v2' } } | null;
  isError: boolean;
} = { isError: false };

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    cliSessionsV2: {
      get: {
        queryOptions: (input: unknown) => {
          mockMetadataInputs.push(input);
          return { queryKey: ['cliSessionsV2.get', input] };
        },
      },
    },
    cloudAgentNext: {
      getSessionMessagesPage: {
        queryOptions: (input: unknown) => {
          mockHistoryInputs.push(input);
          return { queryKey: ['cloudAgentNext.getSessionMessagesPage', input] };
        },
      },
    },
    organizations: {
      cloudAgentNext: {
        getSessionMessagesPage: {
          queryOptions: (input: unknown) => {
            mockHistoryInputs.push(input);
            return { queryKey: ['organizations.cloudAgentNext.getSessionMessagesPage', input] };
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
    return options.queryKey[0] === 'cliSessionsV2.get' ? mockSessionResult : mockHistoryResult;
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
  ])(
    'checks $label workspace sharing via cliSessionsV2.get metadata without history',
    ({ organizationId }) => {
      mockMetadataInputs.length = 0;
      mockHistoryInputs.length = 0;
      mockQueries.length = 0;
      mockSessionResult = { data: { version: 1 }, isError: false };
      mockHistoryResult = { isError: false };

      expect(
        renderSharing({
          kiloSessionId: 'ses_synthetic',
          cloudAgentSessionId: 'workspace_synthetic',
          organizationId,
          enabled: true,
        })
      ).toBe('enabled');
      expect(mockMetadataInputs).toEqual([{ session_id: 'ses_synthetic' }]);
      expect(mockHistoryInputs).toEqual([skipToken]);
      expect(mockQueries[0]).toEqual({
        queryKey: ['cliSessionsV2.get', { session_id: 'ses_synthetic' }],
        retry: 1,
      });
    }
  );

  it('disables sharing for v2 sessions even when a refetch errors', () => {
    mockSessionResult = { data: { version: 2 }, isError: true };
    mockHistoryResult = { isError: false };

    expect(
      renderSharing({
        kiloSessionId: 'ses_synthetic',
        cloudAgentSessionId: 'workspace_synthetic',
        enabled: true,
      })
    ).toBe('Sharing is not available for Kilo v2 sessions.');
  });

  it.each([
    { label: 'personal', organizationId: undefined },
    { label: 'organization', organizationId: 'org_synthetic' },
  ])('falls back to history when $label session version is unknown', ({ organizationId }) => {
    mockMetadataInputs.length = 0;
    mockHistoryInputs.length = 0;
    mockQueries.length = 0;
    mockSessionResult = { data: { version: 0 }, isError: false };
    mockHistoryResult = { data: { source: { version: 'v1' } }, isError: false };

    expect(
      renderSharing({
        kiloSessionId: 'ses_synthetic',
        cloudAgentSessionId: 'workspace_synthetic',
        organizationId,
        enabled: true,
      })
    ).toBe('enabled');
    expect(mockHistoryInputs).toEqual([
      {
        sessionId: 'workspace_synthetic',
        kiloSessionId: 'ses_synthetic',
        limit: 1,
        ...(organizationId === undefined ? {} : { organizationId }),
      },
    ]);
    expect(mockQueries[1]?.retry).toBe(1);
  });

  it('blocks an unconfirmed session whose fallback history is v2', () => {
    mockSessionResult = { data: { version: 0 }, isError: false };
    mockHistoryResult = { data: { source: { version: 'v2' } }, isError: false };

    expect(
      renderSharing({
        kiloSessionId: 'ses_synthetic',
        cloudAgentSessionId: 'workspace_synthetic',
        enabled: true,
      })
    ).toBe('Sharing is not available for Kilo v2 sessions.');
  });

  it('enables an unconfirmed session whose fallback history has no registration', () => {
    mockSessionResult = { data: { version: 0 }, isError: false };
    mockHistoryResult = { data: null, isError: false };

    expect(
      renderSharing({
        kiloSessionId: 'ses_synthetic',
        cloudAgentSessionId: 'workspace_synthetic',
        enabled: true,
      })
    ).toBe('enabled');
  });

  it('does not enable an unconfirmed session when the fallback history read fails', () => {
    mockSessionResult = { data: { version: 0 }, isError: false };
    mockHistoryResult = { isError: true };

    expect(
      renderSharing({
        kiloSessionId: 'ses_synthetic',
        cloudAgentSessionId: 'workspace_synthetic',
        enabled: true,
      })
    ).toContain('could not be checked');
  });

  it('does not enable an unconfirmed session with cached history when either check fails', () => {
    for (const [sessionResult, historyResult] of [
      [
        { data: { version: 0 }, isError: true },
        { data: null, isError: false },
      ],
      [
        { data: { version: 0 }, isError: false },
        { data: null, isError: true },
      ],
    ] as const) {
      mockSessionResult = sessionResult;
      mockHistoryResult = historyResult;

      expect(
        renderSharing({
          kiloSessionId: 'ses_synthetic',
          cloudAgentSessionId: 'workspace_synthetic',
          enabled: true,
        })
      ).toContain('could not be checked');
    }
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
    mockMetadataInputs.length = 0;
    mockHistoryInputs.length = 0;
    mockQueries.length = 0;
    mockSessionResult = { isError: false };
    mockHistoryResult = { isError: false };

    renderSharing({
      kiloSessionId: props.kiloSessionId,
      cloudAgentSessionId: props.cloudAgentSessionId,
      enabled: props.enabled,
    });
    expect(mockMetadataInputs).toEqual([skipToken]);
    expect(mockHistoryInputs).toEqual([skipToken]);
  });
});
