import { beforeEach, describe, expect, it } from '@jest/globals';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { skipToken } from '@tanstack/react-query';
import { useSessionSharing } from './useSessionSharing';

type MetadataQueryState = { data?: { version?: number }; isError: boolean };
type HistoryQueryState = {
  data?: { source?: { version?: 'v1' | 'v2' } } | null;
  isError: boolean;
};
type QueryProbe = {
  metadataState: MetadataQueryState;
  historyState: HistoryQueryState;
  keys: string[];
};
type TrpcProbe = {
  getQueryOptions: jest.Mock;
  getSessionMessagesPage: jest.Mock;
  getOrganizationSessionMessagesPage: jest.Mock;
};

jest.mock('@tanstack/react-query', () => {
  const probe: QueryProbe = {
    metadataState: { isError: false },
    historyState: { isError: false },
    keys: [],
  };
  return {
    __probe: probe,
    skipToken: Symbol('skipToken'),
    useQuery: (options: { queryKey: string[] }) => {
      const key = options.queryKey.join(':');
      probe.keys.push(key);
      return options.queryKey[0] === 'cliSessionsV2' ? probe.metadataState : probe.historyState;
    },
  };
});

jest.mock('@/lib/trpc/utils', () => {
  const probe: TrpcProbe = {
    getQueryOptions: jest.fn((input: unknown) => {
      const queryKey =
        typeof input === 'symbol'
          ? ['cliSessionsV2', 'get', 'skip']
          : ['cliSessionsV2', 'get', JSON.stringify(input)];
      return { queryKey };
    }),
    getSessionMessagesPage: jest.fn(),
    getOrganizationSessionMessagesPage: jest.fn(),
  };
  probe.getSessionMessagesPage.mockImplementation((input: unknown) => ({
    queryKey: [
      'cloudAgentNext',
      'getSessionMessagesPage',
      typeof input === 'symbol' ? 'skip' : JSON.stringify(input),
    ],
  }));
  probe.getOrganizationSessionMessagesPage.mockImplementation((input: unknown) => ({
    queryKey: [
      'organizations',
      'getSessionMessagesPage',
      typeof input === 'symbol' ? 'skip' : JSON.stringify(input),
    ],
  }));
  return {
    __probe: probe,
    useTRPC: () => ({
      cliSessionsV2: {
        get: { queryOptions: probe.getQueryOptions },
      },
      cloudAgentNext: {
        getSessionMessagesPage: { queryOptions: probe.getSessionMessagesPage },
      },
      organizations: {
        cloudAgentNext: {
          getSessionMessagesPage: { queryOptions: probe.getOrganizationSessionMessagesPage },
        },
      },
    }),
  };
});

const queryProbe = (jest.requireMock('@tanstack/react-query') as { __probe: QueryProbe }).__probe;
const trpcProbe = (jest.requireMock('@/lib/trpc/utils') as { __probe: TrpcProbe }).__probe;

function renderSharing(props: Parameters<typeof useSessionSharing>[0]): string | undefined {
  let reason: string | undefined;
  function Probe() {
    reason = useSessionSharing(props);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return reason;
}

const workspaceProps = {
  kiloSessionId: 'ses_synthetic',
  cloudAgentSessionId: 'workspace_synthetic',
  enabled: true,
};

describe('useSessionSharing', () => {
  beforeEach(() => {
    queryProbe.metadataState = { isError: false };
    queryProbe.historyState = { isError: false };
    queryProbe.keys = [];
    trpcProbe.getQueryOptions.mockClear();
    trpcProbe.getSessionMessagesPage.mockClear();
    trpcProbe.getOrganizationSessionMessagesPage.mockClear();
  });

  it('reads session metadata with cliSessionsV2.get instead of session history', () => {
    queryProbe.metadataState = { data: { version: 2 }, isError: false };

    expect(renderSharing({ ...workspaceProps, organizationId: 'org_synthetic' })).toBe(
      'Sharing is not available for Kilo v2 sessions.'
    );
    expect(trpcProbe.getQueryOptions).toHaveBeenCalledWith({ session_id: 'ses_synthetic' });
    expect(queryProbe.keys).toEqual([
      'cliSessionsV2:get:{"session_id":"ses_synthetic"}',
      'cloudAgentNext:getSessionMessagesPage:skip',
    ]);
    expect(trpcProbe.getSessionMessagesPage).toHaveBeenCalledWith(skipToken);
    expect(trpcProbe.getOrganizationSessionMessagesPage).not.toHaveBeenCalled();
  });

  it('keeps sharing enabled for v1 workspace sessions without fetching history', () => {
    queryProbe.metadataState = { data: { version: 1 }, isError: false };
    expect(renderSharing(workspaceProps)).toBeUndefined();
    expect(trpcProbe.getSessionMessagesPage).toHaveBeenCalledWith(skipToken);
  });

  it('checks the conversation source when the persisted version is unknown', () => {
    queryProbe.metadataState = { data: { version: 0 }, isError: false };
    const expectedInput = {
      sessionId: 'workspace_synthetic',
      kiloSessionId: 'ses_synthetic',
      limit: 1,
    };

    queryProbe.historyState = { data: { source: { version: 'v2' } }, isError: false };
    expect(renderSharing(workspaceProps)).toBe('Sharing is not available for Kilo v2 sessions.');
    expect(trpcProbe.getSessionMessagesPage).toHaveBeenCalledWith(expectedInput);

    queryProbe.historyState = { data: { source: { version: 'v1' } }, isError: false };
    expect(renderSharing(workspaceProps)).toBeUndefined();

    queryProbe.historyState = { data: null, isError: false };
    expect(renderSharing(workspaceProps)).toBeUndefined();

    queryProbe.historyState = { isError: false };
    expect(renderSharing(workspaceProps)).toBe('Checking session sharing availability…');

    queryProbe.historyState = { isError: true };
    expect(renderSharing(workspaceProps)).toContain('could not be checked');

    queryProbe.historyState = { data: { source: { version: 'v2' } }, isError: false };
    expect(renderSharing({ ...workspaceProps, organizationId: 'org_synthetic' })).toBe(
      'Sharing is not available for Kilo v2 sessions.'
    );
    expect(trpcProbe.getOrganizationSessionMessagesPage).toHaveBeenCalledWith({
      ...expectedInput,
      organizationId: 'org_synthetic',
    });
  });

  it('reports loading until the session version arrives', () => {
    expect(renderSharing(workspaceProps)).toBe('Checking session sharing availability…');
    expect(trpcProbe.getSessionMessagesPage).toHaveBeenCalledWith(skipToken);
  });

  it('reports a check failure unless the session is already known to be v2', () => {
    for (const state of [
      { isError: true },
      { data: { version: 0 }, isError: true },
      { data: { version: 1 }, isError: true },
    ]) {
      queryProbe.metadataState = state;
      expect(renderSharing(workspaceProps)).toContain('could not be checked');
    }

    queryProbe.metadataState = { data: { version: 2 }, isError: true };
    expect(renderSharing(workspaceProps)).toBe('Sharing is not available for Kilo v2 sessions.');
  });

  it('skips the queries for disabled, missing, or non-workspace sessions', () => {
    expect(renderSharing({ ...workspaceProps, enabled: false })).toBe(
      'Checking session sharing availability…'
    );
    expect(renderSharing({ ...workspaceProps, kiloSessionId: undefined })).toBe(
      'Session ID not available yet.'
    );
    expect(renderSharing({ ...workspaceProps, cloudAgentSessionId: 'agent_synthetic' })).toBe(
      undefined
    );
    expect(renderSharing({ ...workspaceProps, cloudAgentSessionId: null })).toBeUndefined();

    expect(trpcProbe.getQueryOptions.mock.calls).toEqual([
      [skipToken],
      [skipToken],
      [skipToken],
      [skipToken],
    ]);
    expect(queryProbe.keys).toEqual([
      'cliSessionsV2:get:skip',
      'cloudAgentNext:getSessionMessagesPage:skip',
      'cliSessionsV2:get:skip',
      'cloudAgentNext:getSessionMessagesPage:skip',
      'cliSessionsV2:get:skip',
      'cloudAgentNext:getSessionMessagesPage:skip',
      'cliSessionsV2:get:skip',
      'cloudAgentNext:getSessionMessagesPage:skip',
    ]);
    expect(trpcProbe.getSessionMessagesPage.mock.calls).toEqual([
      [skipToken],
      [skipToken],
      [skipToken],
      [skipToken],
    ]);
  });
});
