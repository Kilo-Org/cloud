import { CLOUD_AGENT_CONNECTION_ID } from '@kilocode/app-shared/cloud-agent';
import { createElement } from 'react';
import { onlineManager } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildActiveSessionsTrayInput,
  type CachedActiveSessionsData,
} from '@/lib/active-sessions-live';
import { useActiveSessions } from '@/lib/active-sessions-query';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { createKiloAppQueryClient } from '@/lib/query-client';
import { createTestQueryClient, renderWithProviders } from '@/test/render-with-providers';
import { act } from '@/test/renderer';

const state = vi.hoisted(() => ({
  auth: {
    token: 'account' as string | undefined,
    isLoading: false,
    isSigningOut: false,
    authEpoch: 0,
  },
  organization: { organizationId: null as string | null, isLoaded: true },
  request: vi.fn<() => Promise<CachedActiveSessionsData>>(),
  queryOptions:
    vi.fn<(input: unknown, options: Record<string, unknown>) => Record<string, unknown>>(),
}));

vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ ...state.auth, hasSession: state.auth.token != null }),
}));
vi.mock('@/lib/organization-context', () => ({ useOrganization: () => state.organization }));

function key(input: unknown) {
  return [['activeSessions', 'list'], { input, type: 'query' }];
}

vi.mock('@/lib/trpc', () => {
  const trpc = {
    activeSessions: {
      list: {
        queryKey: key,
        queryOptions: (input: unknown, options: Record<string, unknown>) =>
          state.queryOptions(input, options),
      },
    },
  };
  return { useTRPC: () => trpc };
});

function Probe() {
  useActiveSessions();
  return null;
}

async function advanceBy(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  setSignOutActive(false);
  onlineManager.setOnline(true);
  Object.assign(state.auth, {
    token: 'account',
    isLoading: false,
    isSigningOut: false,
    authEpoch: currentAuthEpoch(),
  });
  Object.assign(state.organization, { organizationId: null, isLoaded: true });
  state.request.mockReset().mockResolvedValue({ sessions: [] });
  state.queryOptions.mockReset().mockImplementation((input, options) => ({
    queryKey: key(input),
    queryFn: state.request,
    ...options,
  }));
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  setSignOutActive(false);
  onlineManager.setOnline(true);
});

type SelectedSession = CachedActiveSessionsData['sessions'][number] | undefined;

function activeRow(
  id: string,
  extra: Record<string, unknown> = {}
): CachedActiveSessionsData['sessions'][number] {
  return {
    id,
    status: 'busy',
    title: `Title ${id}`,
    connectionId: CLOUD_AGENT_CONNECTION_ID,
    cloudAgentSessionId: `cloud-${id}`,
    ...extra,
  };
}

describe('useActiveSessions poll ownership', () => {
  it('configures the query without a React Query interval and fetches only once', async () => {
    const rendered = await renderWithProviders(createElement(Probe), {
      queryClient: createTestQueryClient(),
    });
    await advanceBy(0);
    expect(state.request).toHaveBeenCalledTimes(1);

    expect(state.queryOptions).toHaveBeenCalled();
    const optionArgs = state.queryOptions.mock.calls.map(call => call[1]);
    expect(optionArgs.every(options => options.refetchInterval === false)).toBe(true);

    await advanceBy(60_000);
    expect(state.request).toHaveBeenCalledTimes(1);
    rendered.unmount();
  });

  it('notifies a focused selector only when the selected row changes without narrowing the cache', async () => {
    const matching = activeRow('s1', { cloudAgentSessionId: 'cloud-s1', organizationId: 'org-1' });
    const unrelated = activeRow('s2', { cloudAgentSessionId: 'cloud-s2' });
    state.request.mockResolvedValue({ sessions: [unrelated, matching] });
    const select = (data: CachedActiveSessionsData) =>
      data.sessions.find(
        row =>
          row.connectionId === CLOUD_AGENT_CONNECTION_ID && row.cloudAgentSessionId === 'cloud-s1'
      );

    let renders = 0;
    let selected: SelectedSession = undefined;
    function SelectorProbe() {
      const result = useActiveSessions({ select });
      selected = result.data;
      renders += 1;
      return null;
    }

    const queryClient = createTestQueryClient();
    const rendered = await renderWithProviders(createElement(SelectorProbe), { queryClient });
    await advanceBy(0);
    expect(state.request).toHaveBeenCalledTimes(1);
    const rendersAfterLoad = renders;
    expect(selected).toBe(matching);

    const queryKey = key(buildActiveSessionsTrayInput(undefined));
    const updatedUnrelated = activeRow('s2', {
      cloudAgentSessionId: 'cloud-s2',
      status: 'idle',
    });
    act(() => {
      queryClient.setQueryData(queryKey, { sessions: [updatedUnrelated, matching] });
    });
    await advanceBy(0);
    expect(renders).toBe(rendersAfterLoad);
    expect(selected).toBe(matching);
    expect(queryClient.getQueryData(queryKey)).toEqual({
      sessions: [updatedUnrelated, matching],
    });

    const updatedMatching = activeRow('s1', {
      cloudAgentSessionId: 'cloud-s1',
      organizationId: 'org-1',
      title: 'Renamed',
    });
    act(() => {
      queryClient.setQueryData(queryKey, { sessions: [updatedUnrelated, updatedMatching] });
    });
    await advanceBy(0);
    expect(renders).toBe(rendersAfterLoad + 1);
    expect(selected).toEqual(updatedMatching);
    rendered.unmount();
  });

  it('uses the app default stale window for cached active sessions', async () => {
    const queryKey = key(buildActiveSessionsTrayInput(undefined));

    const recentClient = createKiloAppQueryClient();
    recentClient.setQueryData(queryKey, { sessions: [] }, { updatedAt: Date.now() - 10_000 });
    const recent = await renderWithProviders(createElement(Probe), {
      queryClient: recentClient,
    });
    await advanceBy(0);
    expect(state.request).not.toHaveBeenCalled();
    recent.unmount();
    recentClient.clear();

    state.request.mockClear();
    const staleClient = createKiloAppQueryClient();
    staleClient.setQueryData(queryKey, { sessions: [] }, { updatedAt: Date.now() - 31_000 });
    const stale = await renderWithProviders(createElement(Probe), {
      queryClient: staleClient,
    });
    await advanceBy(0);
    expect(state.request).toHaveBeenCalledTimes(1);
    stale.unmount();
    staleClient.clear();
  });
});
