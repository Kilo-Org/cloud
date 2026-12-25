import { beforeEach, describe, expect, it } from '@jest/globals';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { skipToken } from '@tanstack/react-query';
import { useSessionSharing } from './useSessionSharing';

type SharingQueryState = { data?: { version?: number }; isError: boolean };
type QueryProbe = {
  state: SharingQueryState;
  inputs: unknown[];
  keys: string[];
};
type TrpcProbe = {
  getQueryOptions: jest.Mock;
  getSessionMessagesPage: jest.Mock;
};

jest.mock('@tanstack/react-query', () => {
  const probe: QueryProbe = {
    state: { isError: false },
    inputs: [],
    keys: [],
  };
  return {
    __probe: probe,
    skipToken: Symbol('skipToken'),
    useQuery: (options: { queryKey: string[] }) => {
      probe.keys.push(options.queryKey.join(':'));
      return probe.state;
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
    getSessionMessagesPage: jest.fn(() => {
      throw new Error('shared session history must not be fetched for the sharing gate');
    }),
  };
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
          getSessionMessagesPage: { queryOptions: probe.getSessionMessagesPage },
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
    queryProbe.state = { isError: false };
    queryProbe.inputs = [];
    queryProbe.keys = [];
    trpcProbe.getQueryOptions.mockClear();
    trpcProbe.getSessionMessagesPage.mockClear();
  });

  it('reads session metadata with cliSessionsV2.get instead of session history', () => {
    queryProbe.state = { data: { version: 2 }, isError: false };

    expect(renderSharing({ ...workspaceProps, organizationId: 'org_synthetic' })).toBe(
      'Sharing is not available for Kilo v2 sessions.'
    );
    expect(trpcProbe.getQueryOptions).toHaveBeenCalledWith({ session_id: 'ses_synthetic' });
    expect(queryProbe.keys).toEqual(['cliSessionsV2:get:{"session_id":"ses_synthetic"}']);
    expect(trpcProbe.getSessionMessagesPage).not.toHaveBeenCalled();
  });

  it('keeps sharing enabled for v1 and legacy workspace sessions', () => {
    for (const version of [1, 0]) {
      queryProbe.state = { data: { version }, isError: false };
      expect(renderSharing(workspaceProps)).toBeUndefined();
    }
  });

  it('reports loading until the session version arrives', () => {
    expect(renderSharing(workspaceProps)).toBe('Checking session sharing availability…');
  });

  it('reports a check failure unless the session is already known to be v2', () => {
    for (const state of [
      { isError: true },
      { data: { version: 0 }, isError: true },
      { data: { version: 1 }, isError: true },
    ]) {
      queryProbe.state = state;
      expect(renderSharing(workspaceProps)).toContain('could not be checked');
    }

    queryProbe.state = { data: { version: 2 }, isError: true };
    expect(renderSharing(workspaceProps)).toBe('Sharing is not available for Kilo v2 sessions.');
  });

  it('skips the query for disabled, missing, or non-workspace sessions', () => {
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
      'cliSessionsV2:get:skip',
      'cliSessionsV2:get:skip',
      'cliSessionsV2:get:skip',
    ]);
  });
});
