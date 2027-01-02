/* eslint-disable require-await, @typescript-eslint/require-await -- the fake query factories settle without await because they resolve immediately */
/* eslint-disable max-lines -- one mock harness serves the force-fresh suite and the branch-query suite; splitting it would duplicate every tRPC and react-query fake */
import * as React from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CONTROL_PLANE_DEADLINE_MS } from '@kilocode/event-service';
import {
  getSelectedBranchOverride,
  type NewSessionRepository,
  setSelectedBranchOverride,
} from '@/components/agents/new-session-repository-state';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import {
  PROVIDER_QUERY_SETTLE_BOUND_MS,
  useNewSessionRepos,
  useRepositoryBranches,
} from './use-new-session-repos';

const mocks = vi.hoisted(() => ({
  query: vi.fn(async (_opts: unknown): Promise<unknown> => ({})),
  setQueryData: vi.fn(() => undefined),
  toastError: vi.fn(),
  announceForAccessibility: vi.fn(),
  reportLateLaunchFailure: vi.fn(),
  refreshGitHubForceFresh: vi.fn(async () => undefined),
  openGithub: vi.fn(async (): Promise<void> => undefined),
  listBranches: vi.fn(
    async (_input: unknown, _opts?: { signal?: AbortSignal }): Promise<unknown> => ({
      defaultBranch: 'main',
      branches: ['main'],
    })
  ),
  /** Every `useQuery` call in mount order, so a test can read the branch query's options. */
  queryCalls: [] as { queryKey?: unknown[]; enabled?: boolean; staleTime?: number }[],
  /** Result the branch query (the one with a `queryFn`) reports. */
  branchQueryResult: emptyQueryResult(),
  /** Provider list queries, by their key's first element, still in their first load. */
  pendingProviders: [] as string[],
  /** Options passed to the recent-repositories query hook. */
  recentCalls: [] as unknown[],
  /** The browser launch every provider's connect flow waits on. */
  openAuthorization: vi.fn(async (_url: string): Promise<void> => undefined),
  /** The route push that opens the app's own Bitbucket connect sheet. */
  routerPush: vi.fn(),
}));

function emptyQueryResult(): Record<string, unknown> {
  return {};
}

vi.mock('@kilocode/event-service', () => ({ CONTROL_PLANE_DEADLINE_MS: 12_345 }));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AccessibilityInfo: { announceForAccessibility: mocks.announceForAccessibility },
}));

// The hook pushes the Bitbucket connect sheet through `useSinglePushRoute`,
// which reads `useRouter` and resets its guard on focus; the real module's
// expo-runtime import cannot load in the pure project.
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: mocks.routerPush }),
  useFocusEffect: () => undefined,
}));

vi.mock('sonner-native', () => ({ toast: { error: mocks.toastError } }));

vi.mock('@tanstack/react-query', () => ({
  // Records every call so the branch query's key and `enabled` can be asserted.
  // The provider queries have no `queryFn`; the branch query does, and only it
  // reads `branchQueryResult`.
  useQuery: (options: {
    queryKey?: unknown[];
    enabled?: boolean;
    staleTime?: number;
    queryFn?: unknown;
  }) => {
    mocks.queryCalls.push(options);
    const base = {
      data: undefined,
      isLoading: false,
      isPending: false,
      isError: false,
      isFetching: false,
      isRefetching: false,
      error: null,
      refetch: vi.fn(),
    };
    if (options.queryFn) {
      return { ...base, ...mocks.branchQueryResult };
    }
    // A provider list query: a case holds the providers it names in their first
    // load, which is what a throttled link does to all three at once.
    const pending = mocks.pendingProviders.includes(String(options.queryKey?.[0]));
    return { ...base, isLoading: pending, isPending: pending };
  },
  useQueryClient: () => ({ query: mocks.query, setQueryData: mocks.setQueryData }),
}));

vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'https://app.example.com' }));

vi.mock('@/lib/hooks/use-agent-sessions', () => ({
  useRecentAgentRepositories: (options: unknown) => {
    mocks.recentCalls.push(options);
    return { data: undefined };
  },
}));

vi.mock('@/lib/app-shell-handoff', () => ({
  appShellHandoffUrl: vi.fn(() => Promise.resolve('gitlab-handoff-url')),
}));

vi.mock('@/lib/pr-review/connect-gate-platform', () => ({
  openAuthorizationAndWaitForReturn: mocks.openAuthorization,
  reportLateLaunchFailure: mocks.reportLateLaunchFailure,
}));

vi.mock('@/lib/use-github-repos-refresh', () => ({
  useGitHubReposRefresh: () => ({
    openGitHubIntegration: mocks.openGithub,
    refreshReposForceFresh: mocks.refreshGitHubForceFresh,
    isRefreshingRepos: false,
  }),
}));

vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    cloudAgentNext: { listRepositoryBranches: { query: mocks.listBranches } },
    organizations: { cloudAgentNext: { listRepositoryBranches: { query: mocks.listBranches } } },
  },
  useTRPC: () => ({
    cloudAgentNext: {
      listGitHubRepositories: {
        queryOptions: (_input: unknown, opts?: Record<string, unknown>) => ({
          queryKey: ['github'],
          ...opts,
        }),
        queryKey: () => ['github'],
      },
      listGitLabRepositories: {
        queryOptions: (
          { forceRefresh }: { forceRefresh: boolean },
          opts?: Record<string, unknown>
        ) => ({
          queryKey: ['gitlab', forceRefresh],
          ...opts,
        }),
        queryKey: ({ forceRefresh }: { forceRefresh: boolean }) => ['gitlab', forceRefresh],
      },
      listRepositoryBranches: {
        queryKey: (input: unknown) => ['branches', input],
      },
    },
    organizations: {
      cloudAgentNext: {
        listGitHubRepositories: {
          queryOptions: (_input: unknown, opts?: Record<string, unknown>) => ({
            queryKey: ['github'],
            ...opts,
          }),
          queryKey: () => ['github'],
        },
        listGitLabRepositories: {
          queryOptions: (
            { forceRefresh }: { forceRefresh: boolean },
            opts?: Record<string, unknown>
          ) => ({
            queryKey: ['gitlab', forceRefresh],
            ...opts,
          }),
          queryKey: ({ forceRefresh }: { forceRefresh: boolean }) => ['gitlab', forceRefresh],
        },
        listBitbucketRepositories: {
          queryOptions: (
            { forceRefresh }: { forceRefresh: boolean },
            opts?: Record<string, unknown>
          ) => ({
            queryKey: ['bitbucket', forceRefresh],
            ...opts,
          }),
          queryKey: ({ forceRefresh }: { forceRefresh: boolean }) => ['bitbucket', forceRefresh],
        },
        listRepositoryBranches: {
          queryKey: (input: unknown) => ['org-branches', input],
        },
      },
    },
  }),
}));

type ReposResult = ReturnType<typeof useNewSessionRepos>;

function Harness({
  organizationId,
  enabled,
  resultRef,
}: {
  organizationId: string | undefined;
  enabled?: boolean;
  resultRef: { current: ReposResult | null };
}) {
  const result = useNewSessionRepos({ organizationId, enabled });
  resultRef.current = result;
  return null;
}

function mountRepos(organizationId: string | undefined) {
  const resultRef: { current: ReposResult | null } = { current: null };
  act(() => {
    TestRenderer.create(React.createElement(Harness, { organizationId, resultRef }));
  });
  return resultRef;
}

function requireResult(resultRef: { current: ReposResult | null }): ReposResult {
  const result = resultRef.current;
  if (result === null) {
    throw new Error('useNewSessionRepos did not run');
  }
  return result;
}

/** Mount the hook and keep the renderer, so a case can change the organization prop or re-render. */
function mountReposScoped(initialOrganizationId: string | undefined) {
  const resultRef: { current: ReposResult | null } = { current: null };
  const renderer: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
  let organizationId = initialOrganizationId;
  act(() => {
    renderer.current = TestRenderer.create(
      React.createElement(Harness, { organizationId, resultRef })
    );
  });
  return {
    result: () => requireResult(resultRef),
    /**
     * Render the same props again with whatever the fakes now report. The
     * provider queries are the fake's own state, so this is how a case moves
     * them — a retry of a list that is still in flight, or a list that answered.
     */
    rerender() {
      act(() => {
        renderer.current?.update(React.createElement(Harness, { organizationId, resultRef }));
      });
      return requireResult(resultRef);
    },
    changeScope(nextOrganizationId: string | undefined) {
      organizationId = nextOrganizationId;
      act(() => {
        renderer.current?.update(React.createElement(Harness, { organizationId, resultRef }));
      });
      return requireResult(resultRef);
    },
  };
}

// Every provider's force-fresh reads `query` with a `queryKey` whose first
// element names the provider, so the fake can answer Bitbucket and GitLab
// differently from one call site.
function mockFetchQuery(resultForBitbucket: unknown, gitlabAndGithub: unknown) {
  mocks.query.mockImplementation(async (opts: unknown) => {
    const queryKey = (opts as { queryKey?: unknown[] }).queryKey;
    return Array.isArray(queryKey) && queryKey[0] === 'bitbucket'
      ? resultForBitbucket
      : gitlabAndGithub;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  setSignOutActive(false);
  bumpAuthEpoch();
  mocks.query.mockImplementation(async (_opts: unknown) => ({ repositories: [] }));
  mocks.queryCalls.length = 0;
  mocks.branchQueryResult = {};
  mocks.pendingProviders = [];
  mocks.recentCalls.length = 0;
});

describe('useNewSessionRepos deferral', () => {
  it('defaults eager fetching on so existing callers keep their behavior', () => {
    mountRepos('org-1');

    expect(mocks.queryCalls.map(options => options.enabled)).toEqual([true, true, true]);
    expect(mocks.recentCalls).toEqual([{ organizationId: 'org-1', enabled: true }]);
  });

  it('gates every provider and recent query when enabled is false', () => {
    const resultRef: { current: ReposResult | null } = { current: null };
    act(() => {
      TestRenderer.create(
        React.createElement(Harness, { organizationId: 'org-1', enabled: false, resultRef })
      );
    });

    expect(mocks.queryCalls.map(options => options.enabled)).toEqual([false, false, false]);
    expect(mocks.recentCalls).toEqual([{ organizationId: 'org-1', enabled: false }]);
    expect(requireResult(resultRef).providerQueriesResolved).toBe(true);
  });
});

describe('useNewSessionRepos force-fresh Bitbucket cache write', () => {
  it('does not overwrite the normal cache and toasts when a force-fresh is temporarily unavailable', async () => {
    mockFetchQuery(
      { status: 'temporarily_unavailable', repositories: [] },
      { repositories: [], integrationInstalled: true }
    );
    const resultRef = mountRepos('org-1');

    await act(async () => {
      await requireResult(resultRef).refreshReposForceFresh();
    });

    // The Bitbucket forceRefresh:false key must stay untouched so an existing
    // `available` cache survives a transient outage.
    expect(mocks.setQueryData).not.toHaveBeenCalledWith(['bitbucket', false], expect.anything());
    expect(mocks.toastError).toHaveBeenCalledWith(
      'Could not refresh repositories. Please try again.',
      undefined
    );
    expect(mocks.announceForAccessibility).toHaveBeenCalledWith(
      'Could not refresh repositories. Please try again.'
    );
  });

  it('writes the normal cache and stays silent when a force-fresh is available', async () => {
    const available = {
      status: 'available',
      repositories: [
        { fullName: 'workspace/repo', private: false, workspaceUuid: 'ws-1', id: 'id-1' },
      ],
    };
    mockFetchQuery(available, { repositories: [], integrationInstalled: true });
    const resultRef = mountRepos('org-1');

    await act(async () => {
      await requireResult(resultRef).refreshReposForceFresh();
    });

    expect(mocks.setQueryData).toHaveBeenCalledWith(['bitbucket', false], available);
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.announceForAccessibility).not.toHaveBeenCalled();
  });
});

// The shared force-refresh flows fence cache writes and the aggregated toast
// to the auth epoch captured when the refresh started.
describe('useNewSessionRepos force-fresh auth fencing', () => {
  function deferred<T>() {
    let resolve: (value: T) => void = () => undefined;
    const promise = new Promise<T>(_resolve => {
      resolve = _resolve;
    });
    return { promise, resolve };
  }

  function deferProviderQueries() {
    const gitlab = deferred<unknown>();
    const bitbucket = deferred<unknown>();
    mocks.query.mockImplementation((opts: unknown) => {
      const queryKey = (opts as { queryKey?: unknown[] }).queryKey;
      return Array.isArray(queryKey) && queryKey[0] === 'bitbucket'
        ? bitbucket.promise
        : gitlab.promise;
    });
    return {
      resolve: () => {
        gitlab.resolve({ repositories: [], integrationInstalled: true });
        bitbucket.resolve({ status: 'available', repositories: [] });
      },
    };
  }

  it('skips GitLab and Bitbucket cache writes and the toast when sign-out starts in flight', async () => {
    const providers = deferProviderQueries();
    const resultRef = mountRepos('org-1');
    let refreshPromise: Promise<void> | undefined = undefined;
    act(() => {
      refreshPromise = requireResult(resultRef).refreshReposForceFresh();
    });

    await act(async () => {
      setSignOutActive(true);
      providers.resolve();
      await refreshPromise;
    });

    expect(mocks.setQueryData).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.announceForAccessibility).not.toHaveBeenCalled();
  });

  it('skips GitLab and Bitbucket cache writes and the toast when the account switches in flight', async () => {
    const providers = deferProviderQueries();
    const resultRef = mountRepos('org-1');
    let refreshPromise: Promise<void> | undefined = undefined;
    act(() => {
      refreshPromise = requireResult(resultRef).refreshReposForceFresh();
    });

    await act(async () => {
      bumpAuthEpoch();
      providers.resolve();
      await refreshPromise;
    });

    expect(mocks.setQueryData).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.announceForAccessibility).not.toHaveBeenCalled();
  });
});

describe('useNewSessionRepos provider staleTime', () => {
  // The three provider list queries are expensive, so they must not refetch on
  // every mount of the new-session form. The force-fresh flows above write
  // fresh results into these same keys.
  function expectProviderStaleTime() {
    expect(mocks.queryCalls.map(options => options.queryKey?.[0])).toEqual([
      'github',
      'gitlab',
      'bitbucket',
    ]);
    for (const options of mocks.queryCalls) {
      expect(options.staleTime).toBe(300_000);
    }
  }

  it('gives every provider repository query a five-minute staleTime (personal)', () => {
    mountRepos(undefined);

    expectProviderStaleTime();
  });

  it('gives every provider repository query a five-minute staleTime (organization)', () => {
    mountRepos('org-1');

    expectProviderStaleTime();
  });
});

// The form paints its Ambiente row on the repository region's settled signal, so
// a provider list that never lands must not withhold it: the wait is bounded,
// and a scope change re-arms the bound for the scope it now asks about.
describe('useNewSessionRepos provider settle bound', () => {
  const ALL_PROVIDERS = ['github', 'gitlab', 'bitbucket'];

  it('derives the settle bound from the control-plane deadline', () => {
    expect(PROVIDER_QUERY_SETTLE_BOUND_MS).toBe(CONTROL_PLANE_DEADLINE_MS);
  });

  it('stops waiting for provider lists that outlive the bound and keeps them settled', () => {
    vi.useFakeTimers();
    try {
      mocks.pendingProviders = ALL_PROVIDERS;
      const mounted = mountReposScoped('org-1');

      expect(mounted.result().providerQueriesResolved).toBe(false);

      act(() => {
        vi.advanceTimersByTime(CONTROL_PLANE_DEADLINE_MS);
      });
      expect(mounted.result().providerQueriesResolved).toBe(true);

      // The lists are still in flight, so the bound — not their answer —
      // released the region, and the same wait stays released.
      act(() => {
        vi.advanceTimersByTime(CONTROL_PLANE_DEADLINE_MS);
      });
      expect(mounted.result().providerQueriesResolved).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles on the provider answers that arrive before the bound', () => {
    const mounted = mountReposScoped('org-1');

    // Every list answered, so no timer had to run for the region to be final.
    expect(mounted.result().providerQueriesResolved).toBe(true);
  });

  it('settles at the bound even when the lists are still loading', () => {
    vi.useFakeTimers();
    try {
      mocks.pendingProviders = ALL_PROVIDERS;
      const mounted = mountReposScoped('org-1');

      // Every list is in its first load and none has answered: without the bound
      // the region would wait for all of them, and the form's rows with it.
      expect(mounted.result().providerQueriesResolved).toBe(false);

      act(() => {
        vi.advanceTimersByTime(CONTROL_PLANE_DEADLINE_MS);
      });

      expect(mounted.result().providerQueriesResolved).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the region settled across a retry of the same lists', () => {
    vi.useFakeTimers();
    try {
      mocks.pendingProviders = ALL_PROVIDERS;
      const mounted = mountReposScoped('org-1');
      act(() => {
        vi.advanceTimersByTime(CONTROL_PLANE_DEADLINE_MS);
      });
      expect(mounted.result().providerQueriesResolved).toBe(true);

      // A retry re-issues the same lists. It is the same question, so the rows
      // that are already on screen must stay: a bound keyed to the request
      // re-armed here and dropped them again.
      mocks.pendingProviders = [];
      expect(mounted.rerender().providerQueriesResolved).toBe(true);
      mocks.pendingProviders = ALL_PROVIDERS;
      expect(mounted.rerender().providerQueriesResolved).toBe(true);

      // No timer ran for either render: the scope was already settled.
      expect(mounted.result().providerQueriesResolved).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits out the bound again after an organization change', () => {
    vi.useFakeTimers();
    try {
      mocks.pendingProviders = ALL_PROVIDERS;
      const mounted = mountReposScoped('org-1');
      act(() => {
        vi.advanceTimersByTime(CONTROL_PLANE_DEADLINE_MS);
      });
      expect(mounted.result().providerQueriesResolved).toBe(true);

      // The new scope asks its own question, so the previous scope's expiry
      // cannot settle it: the region waits again from the change.
      expect(mounted.changeScope('org-2').providerQueriesResolved).toBe(false);

      act(() => {
        vi.advanceTimersByTime(CONTROL_PLANE_DEADLINE_MS - 1);
      });
      expect(mounted.result().providerQueriesResolved).toBe(false);

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(mounted.result().providerQueriesResolved).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the repositories-settled flag to the provider answers', () => {
    vi.useFakeTimers();
    try {
      mocks.pendingProviders = ALL_PROVIDERS;
      const mounted = mountReposScoped('org-1');
      expect(mounted.result().reposSettled).toBe(false);

      act(() => {
        vi.advanceTimersByTime(CONTROL_PLANE_DEADLINE_MS);
      });

      // The bound releases the form's rows; it never reports that a repository
      // list arrived, so the picker's own content waits for a real answer.
      expect(mounted.result().providerQueriesResolved).toBe(true);
      expect(mounted.result().reposSettled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('useNewSessionRepos connect busy state', () => {
  // The connect flow's first step is a network round trip (GitHub mints an
  // install state), so the control that starts it has to show the flow running
  // from the tap; a caller reading only `isRetrying` sees nothing until the
  // round trip settles, which is what made the tap look inert.
  function deferred(): { promise: Promise<void>; resolve: () => void } {
    let settle: (() => void) | undefined = undefined;
    const promise = new Promise<void>(resolve => {
      settle = resolve;
    });

    return { promise, resolve: () => settle?.() };
  }

  it('reports the provider whose connect flow is running and clears it after', async () => {
    const pending = deferred();
    mocks.openGithub.mockImplementation(async () => pending.promise);
    const resultRef = mountRepos(undefined);

    act(() => {
      requireResult(resultRef).openIntegration('github');
    });
    expect(requireResult(resultRef).connectingProvider).toBe('github');

    await act(async () => {
      pending.resolve();
      await pending.promise;
    });
    expect(requireResult(resultRef).connectingProvider).toBeNull();
  });

  it('reports a GitLab flow, which mints the shell hand-off before opening the browser', async () => {
    const pending = deferred();
    mocks.openAuthorization.mockImplementation(async () => pending.promise);
    const resultRef = mountRepos('org-1');

    act(() => {
      requireResult(resultRef).openIntegration('gitlab');
    });
    expect(requireResult(resultRef).connectingProvider).toBe('gitlab');

    await act(async () => {
      pending.resolve();
      await pending.promise;
    });
    expect(mocks.openAuthorization).toHaveBeenCalledWith('gitlab-handoff-url');
    expect(requireResult(resultRef).connectingProvider).toBeNull();
  });

  it('opens the app connect sheet instead of the browser for Bitbucket', () => {
    const resultRef = mountRepos('org-1');

    act(() => {
      requireResult(resultRef).openIntegration('bitbucket');
    });

    // The token is pasted in the app's own sheet, so the tap is synchronous:
    // there is no browser wait to report as a running flow.
    expect(mocks.routerPush).toHaveBeenCalledWith({
      pathname: '/(app)/bitbucket-connect',
      params: { scope: 'org-1' },
    });
    expect(mocks.openAuthorization).not.toHaveBeenCalled();
    expect(requireResult(resultRef).connectingProvider).toBeNull();
  });

  it('opens the Bitbucket connect sheet once for a double tap', () => {
    const resultRef = mountRepos('org-1');

    act(() => {
      requireResult(resultRef).openIntegration('bitbucket');
      requireResult(resultRef).openIntegration('bitbucket');
    });

    expect(mocks.routerPush).toHaveBeenCalledTimes(1);
    expect(mocks.routerPush).toHaveBeenCalledWith({
      pathname: '/(app)/bitbucket-connect',
      params: { scope: 'org-1' },
    });
  });

  it('ignores a second tap while a connect flow runs', () => {
    const pending = deferred();
    mocks.openGithub.mockImplementation(async () => pending.promise);
    const resultRef = mountRepos(undefined);

    act(() => {
      requireResult(resultRef).openIntegration('github');
    });
    act(() => {
      requireResult(resultRef).openIntegration('github');
      requireResult(resultRef).openIntegration('gitlab');
    });

    // One mint, one browser: the second tap never reaches another flow.
    expect(mocks.openGithub).toHaveBeenCalledTimes(1);
    expect(mocks.openAuthorization).not.toHaveBeenCalled();
    expect(requireResult(resultRef).connectingProvider).toBe('github');
  });

  it('clears the busy state when the flow fails', async () => {
    mocks.openAuthorization.mockImplementationOnce(async () => {
      throw new Error('no browser');
    });
    const resultRef = mountRepos('org-1');

    await act(async () => {
      requireResult(resultRef).openIntegration('gitlab');
    });

    expect(mocks.toastError).toHaveBeenCalledWith(
      'Could not open GitLab setup. Please try again.',
      undefined
    );
    expect(mocks.announceForAccessibility).toHaveBeenCalledWith(
      'Could not open GitLab setup. Please try again.'
    );
    expect(requireResult(resultRef).connectingProvider).toBeNull();
  });

  it('announces a GitLab setup failure reported after the browser returns', async () => {
    mocks.reportLateLaunchFailure.mockImplementationOnce(
      (_wait: unknown, handlers: { onFailure: () => void }) => {
        handlers.onFailure();
      }
    );
    const resultRef = mountRepos('org-1');

    await act(async () => {
      requireResult(resultRef).openIntegration('gitlab');
    });

    expect(mocks.toastError).toHaveBeenCalledWith(
      'Could not open GitLab setup. Please try again.',
      undefined
    );
    expect(mocks.announceForAccessibility).toHaveBeenCalledWith(
      'Could not open GitLab setup. Please try again.'
    );
  });

  it('stays silent through the announcement path when the GitLab flow fails because the session ended', async () => {
    const sessionEnded = Object.assign(new Error('UNAUTHORIZED'), {
      data: { code: 'UNAUTHORIZED', httpStatus: 401, authRequired: true },
    });
    mocks.openAuthorization.mockImplementationOnce(async () => {
      throw sessionEnded;
    });
    const resultRef = mountRepos('org-1');

    await act(async () => {
      requireResult(resultRef).openIntegration('gitlab');
    });

    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.announceForAccessibility).not.toHaveBeenCalled();
  });

  it('skips the post-return refresh when sign-out starts during the GitLab browser wait', async () => {
    const pending = deferred();
    mocks.openAuthorization.mockImplementationOnce(async () => pending.promise);
    const resultRef = mountRepos('org-1');

    act(() => {
      requireResult(resultRef).openIntegration('gitlab');
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.openAuthorization).toHaveBeenCalledTimes(1);
    await act(async () => {
      setSignOutActive(true);
      pending.resolve();
      await pending.promise;
    });

    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.setQueryData).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('skips the post-return refresh when the account switches during the GitLab browser wait', async () => {
    const pending = deferred();
    mocks.openAuthorization.mockImplementationOnce(async () => pending.promise);
    const resultRef = mountRepos('org-1');

    act(() => {
      requireResult(resultRef).openIntegration('gitlab');
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.openAuthorization).toHaveBeenCalledTimes(1);
    await act(async () => {
      bumpAuthEpoch();
      pending.resolve();
      await pending.promise;
    });

    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.setQueryData).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('guards a late GitLab launch failure after an account switch', async () => {
    let lateFailure: (() => void) | undefined = undefined;
    mocks.reportLateLaunchFailure.mockImplementationOnce(
      (_wait: unknown, handlers: { onFailure: () => void }) => {
        lateFailure = handlers.onFailure;
      }
    );
    const resultRef = mountRepos('org-1');

    await act(async () => {
      requireResult(resultRef).openIntegration('gitlab');
    });
    bumpAuthEpoch();
    act(() => {
      lateFailure?.();
    });

    expect(mocks.toastError).not.toHaveBeenCalled();
  });
});

// ── Branches of the selected repository ──────────────────────────────

type BranchesResult = ReturnType<typeof useRepositoryBranches>;

const githubRepo: NewSessionRepository = {
  platform: 'github',
  fullName: 'owner/repo',
  isPrivate: false,
};
const bitbucketRepo: NewSessionRepository = {
  platform: 'bitbucket',
  fullName: 'team/repo',
  isPrivate: true,
  workspaceUuid: 'ws-1',
  repositoryUuid: 'id-1',
};

function BranchHarness({
  repository,
  organizationId,
  resultRef,
}: {
  repository: NewSessionRepository | null;
  organizationId: string | undefined;
  resultRef: { current: BranchesResult | null };
}) {
  resultRef.current = useRepositoryBranches(repository, organizationId);
  return null;
}

function mountBranches(repository: NewSessionRepository | null, organizationId?: string) {
  const resultRef: { current: BranchesResult | null } = { current: null };
  act(() => {
    TestRenderer.create(
      React.createElement(BranchHarness, { repository, organizationId, resultRef })
    );
  });
  const result = resultRef.current;
  if (result === null) {
    throw new Error('useRepositoryBranches did not run');
  }
  return result;
}

/** The recorded branch query — the only `useQuery` call that carries a `queryFn`. */
function branchQueryOptions() {
  const options = mocks.queryCalls.at(-1);
  if (!options) {
    throw new Error('no query was issued');
  }
  return options;
}

describe('useRepositoryBranches', () => {
  it('does not query until a repository is selected', () => {
    const result = mountBranches(null);

    expect(branchQueryOptions().enabled).toBe(false);
    expect(result.isEnabled).toBe(false);
    expect(result.isLoading).toBe(false);
  });

  it('queries the personal procedure for a selected repository', () => {
    const result = mountBranches(githubRepo);

    expect(result.isEnabled).toBe(true);
    expect(branchQueryOptions().enabled).toBe(true);
    expect(branchQueryOptions().queryKey?.[0]).toBe('branches');
    expect(branchQueryOptions().staleTime).toBe(300_000);
  });

  it('queries the organization procedure inside an organization', () => {
    mountBranches(githubRepo, 'org-1');

    expect(branchQueryOptions().queryKey?.[0]).toBe('org-branches');
    expect(branchQueryOptions().staleTime).toBe(300_000);
    expect(branchQueryOptions().queryKey?.[1]).toMatchObject({
      organizationId: 'org-1',
      platform: 'github',
      repository: { fullName: 'owner/repo' },
    });
  });

  it('keys the cache by the full repository identity, uuids included', () => {
    mountBranches(bitbucketRepo, 'org-1');
    const first = branchQueryOptions().queryKey;
    mountBranches({ ...bitbucketRepo, workspaceUuid: 'ws-2', repositoryUuid: 'id-2' }, 'org-1');
    const second = branchQueryOptions().queryKey;

    expect(first).not.toEqual(second);
  });

  it('never queries a personal Bitbucket repository (organizations only)', () => {
    const result = mountBranches(bitbucketRepo);

    expect(result.isEnabled).toBe(false);
    expect(branchQueryOptions().enabled).toBe(false);
  });

  it('moves the query to the new organization on the render that changes the prop', () => {
    // The scope is a PROP, so an in-place org change must never leave a render
    // in which the branch query still targets the previous organization.
    const resultRef: { current: BranchesResult | null } = { current: null };
    const renderer: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
    act(() => {
      renderer.current = TestRenderer.create(
        React.createElement(BranchHarness, {
          repository: githubRepo,
          organizationId: 'org-1',
          resultRef,
        })
      );
    });
    expect(branchQueryOptions().queryKey?.[1]).toMatchObject({ organizationId: 'org-1' });

    mocks.queryCalls.length = 0;
    act(() => {
      renderer.current?.update(
        React.createElement(BranchHarness, {
          repository: githubRepo,
          organizationId: 'org-2',
          resultRef,
        })
      );
    });

    expect(resultRef.current?.isEnabled).toBe(true);
    const afterChange = mocks.queryCalls.filter(options => options.enabled !== false);
    expect(afterChange.length).toBeGreaterThan(0);
    for (const options of afterChange) {
      expect(options.queryKey?.[1]).toMatchObject({ organizationId: 'org-2' });
    }
  });

  it('reports a transient failure as retryable', () => {
    mocks.branchQueryResult = {
      isError: true,
      error: { data: { code: 'BAD_GATEWAY' } },
    };
    const result = mountBranches(githubRepo);

    expect(result.isRetryableError).toBe(true);
    expect(result.isPermanentError).toBe(false);
  });

  it('reports a refusal a retry cannot fix as permanent', () => {
    mocks.branchQueryResult = { isError: true, error: { data: { code: 'FORBIDDEN' } } };
    const result = mountBranches(githubRepo);

    expect(result.isPermanentError).toBe(true);
    expect(result.isRetryableError).toBe(false);
  });

  it('classifies a server-shaped error envelope', () => {
    mocks.branchQueryResult = {
      isError: true,
      error: { shape: { data: { code: 'FORBIDDEN' } } },
    };
    const result = mountBranches(githubRepo);

    expect(result.isPermanentError).toBe(true);
    expect(result.isRetryableError).toBe(false);
  });

  it('reports a refused provider connection as permanent, not retryable', () => {
    // The selector has no reconnect control, so a refused connection takes the
    // same note as a permission refusal instead of a retry that cannot work.
    mocks.branchQueryResult = { isError: true, error: { data: { code: 'PRECONDITION_FAILED' } } };
    const result = mountBranches(githubRepo);

    expect(result.isPermanentError).toBe(true);
    expect(result.isRetryableError).toBe(false);
  });

  it('reports the provider default and an empty list without an override', () => {
    mocks.branchQueryResult = { data: { defaultBranch: null, branches: [] } };
    const result = mountBranches(githubRepo);

    expect(result.branches).toEqual([]);
    expect(result.defaultBranch).toBeNull();
    expect(getSelectedBranchOverride(githubRepo)).toBeNull();
  });

  it('carries the partial-listing flag so the selector can say the list is incomplete', () => {
    mocks.branchQueryResult = {
      data: { defaultBranch: 'main', branches: ['main', 'release'], truncated: true },
    };
    expect(mountBranches(githubRepo).truncated).toBe(true);

    mocks.branchQueryResult = { data: { defaultBranch: 'main', branches: ['main'] } };
    expect(mountBranches(githubRepo).truncated).toBe(false);
  });

  it('fetches through the organization procedure when the query runs', async () => {
    mountBranches(githubRepo, 'org-1');
    const queryFn = (
      branchQueryOptions() as {
        queryFn?: (context: { signal: AbortSignal }) => Promise<unknown>;
      }
    ).queryFn;
    const controller = new AbortController();

    await queryFn?.({ signal: controller.signal });

    expect(mocks.listBranches).toHaveBeenCalledWith(
      {
        organizationId: 'org-1',
        platform: 'github',
        repository: { fullName: 'owner/repo' },
      },
      { signal: controller.signal }
    );
  });

  it('fetches through the personal procedure with the query signal', async () => {
    mountBranches(githubRepo);
    const queryFn = (
      branchQueryOptions() as {
        queryFn?: (context: { signal: AbortSignal }) => Promise<unknown>;
      }
    ).queryFn;
    const controller = new AbortController();

    await queryFn?.({ signal: controller.signal });

    expect(mocks.listBranches).toHaveBeenCalledWith(
      { platform: 'github', repository: { fullName: 'owner/repo' } },
      { signal: controller.signal }
    );
  });

  it('propagates abort from the query signal to the branch request', async () => {
    let observed: AbortSignal | undefined = undefined;
    let aborted = false;
    mocks.listBranches.mockImplementationOnce(
      (_input: unknown, opts?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          observed = opts?.signal;
          opts?.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        })
    );
    mountBranches(githubRepo, 'org-1');
    const queryFn = (
      branchQueryOptions() as {
        queryFn?: (context: { signal: AbortSignal }) => Promise<unknown>;
      }
    ).queryFn;
    const controller = new AbortController();

    const pending = queryFn?.({ signal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toThrow('aborted');
    expect(observed).toBe(controller.signal);
    expect(aborted).toBe(true);
  });

  it('returns the listing when the query signal is not aborted', async () => {
    mocks.listBranches.mockResolvedValueOnce({
      defaultBranch: 'develop',
      branches: ['develop'],
    });
    mountBranches(githubRepo, 'org-1');
    const queryFn = (
      branchQueryOptions() as {
        queryFn?: (context: { signal: AbortSignal }) => Promise<unknown>;
      }
    ).queryFn;
    const controller = new AbortController();

    await expect(queryFn?.({ signal: controller.signal })).resolves.toEqual({
      defaultBranch: 'develop',
      branches: ['develop'],
    });
  });
});

// A request that never answers must not present as progress forever: after the
// settle bound the row offers the retry while the query keeps running.
describe('useRepositoryBranches settle bound', () => {
  const SETTLE_BOUND_MS = CONTROL_PLANE_DEADLINE_MS;

  function mountBound(repository: NewSessionRepository) {
    const resultRef: { current: BranchesResult | null } = { current: null };
    const renderer: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
    act(() => {
      renderer.current = TestRenderer.create(
        React.createElement(BranchHarness, {
          repository,
          organizationId: undefined,
          resultRef,
        })
      );
    });
    function rerender(next: NewSessionRepository) {
      act(() => {
        renderer.current?.update(
          React.createElement(BranchHarness, {
            repository: next,
            organizationId: undefined,
            resultRef,
          })
        );
      });
      return resultRef.current;
    }
    return { result: resultRef.current, rerender, resultRef };
  }

  it('replaces a request that outlives the bound with the retry', () => {
    vi.useFakeTimers();
    try {
      mocks.branchQueryResult = { isPending: true, isFetching: true };
      const mounted = mountBound(githubRepo);

      expect(mounted.result?.isLoading).toBe(true);
      expect(mounted.result?.isRetryableError).toBe(false);

      act(() => {
        vi.advanceTimersByTime(SETTLE_BOUND_MS);
      });

      const settled = mounted.resultRef.current;
      expect(settled?.isLoading).toBe(false);
      expect(settled?.isRetryableError).toBe(true);
      expect(settled?.isPermanentError).toBe(false);
      // The stuck request is still in flight, so the retry stays pressable
      // rather than reporting progress it cannot make; a refetch cancels it.
      expect(settled?.isRetrying).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports retry progress only for a retry after a real failure', () => {
    mocks.branchQueryResult = { isError: true, isFetching: true, error: { data: {} } };
    const result = mountBound(githubRepo).result;

    expect(result?.isRetryableError).toBe(true);
    expect(result?.isRetrying).toBe(true);
  });

  it('re-arms the bound for a different repository', () => {
    vi.useFakeTimers();
    try {
      mocks.branchQueryResult = { isPending: true, isFetching: true };
      const mounted = mountBound(githubRepo);

      act(() => {
        vi.advanceTimersByTime(SETTLE_BOUND_MS);
      });
      expect(mounted.resultRef.current?.isRetryableError).toBe(true);

      const next = mounted.rerender({ ...githubRepo, fullName: 'owner/other' });

      expect(next?.isLoading).toBe(true);
      expect(next?.isRetryableError).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the branches, not the bound, once the request lands', () => {
    vi.useFakeTimers();
    try {
      mocks.branchQueryResult = { isPending: true, isFetching: true };
      const mounted = mountBound(githubRepo);
      act(() => {
        vi.advanceTimersByTime(SETTLE_BOUND_MS);
      });
      expect(mounted.resultRef.current?.isRetryableError).toBe(true);

      mocks.branchQueryResult = { data: { defaultBranch: 'main', branches: ['main'] } };
      const landed = mounted.rerender(githubRepo);

      expect(landed?.isLoading).toBe(false);
      expect(landed?.isRetryableError).toBe(false);
      expect(landed?.branches).toEqual(['main']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('branch overrides across a repository change', () => {
  it('drops a branch chosen for another repository', () => {
    setSelectedBranchOverride(githubRepo, 'release/2.0');
    expect(getSelectedBranchOverride(githubRepo)).toBe('release/2.0');
    expect(getSelectedBranchOverride({ ...githubRepo, platform: 'gitlab' })).toBeNull();
  });
});
