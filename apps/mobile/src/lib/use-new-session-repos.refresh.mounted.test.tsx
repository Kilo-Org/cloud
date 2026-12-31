// Mounted regression for the Refresh repositories toast: the providers that
// fail in one refresh share one toast, and a refresh that failed only because
// the session ended stays silent, so no toast lands over the login screen.

import { createElement } from 'react';
import { toast } from 'sonner-native';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { act, TestRenderer } from '@/test/renderer';

import { useNewSessionRepos } from './use-new-session-repos';

type QueryOptions = { queryKey: string[] };

const world = vi.hoisted(() => ({
  query: vi.fn<(options: QueryOptions) => Promise<unknown>>(),
  setQueryData: vi.fn(),
  announceForAccessibility: vi.fn(),
  refresh: null as (() => Promise<void>) | null,
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AccessibilityInfo: { announceForAccessibility: world.announceForAccessibility },
}));

vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useFocusEffect: () => undefined,
}));

vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));

vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isRefetching: false,
  }),
  useQueryClient: () => ({ query: world.query, setQueryData: world.setQueryData }),
}));

vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'https://app.example.com' }));

vi.mock('@/lib/hooks/use-agent-sessions', () => ({
  useRecentAgentRepositories: () => ({ data: undefined }),
}));

vi.mock('@/lib/app-shell-handoff', () => ({ appShellHandoffUrl: vi.fn() }));

vi.mock('@/lib/pr-review/connect-gate-platform', () => ({
  openAuthorizationAndWaitForReturn: vi.fn(),
  reportLateLaunchFailure: vi.fn(),
}));

function provider(name: string) {
  return {
    queryOptions: () => ({ queryKey: [name] }),
    queryKey: () => [name],
  };
}

vi.mock('@/lib/trpc', () => ({
  trpcClient: {},
  useTRPC: () => ({
    cloudAgentNext: {
      listGitHubRepositories: provider('github'),
      listGitLabRepositories: provider('gitlab'),
    },
    organizations: {
      cloudAgentNext: {
        listGitHubRepositories: provider('github'),
        listGitLabRepositories: provider('gitlab'),
        listBitbucketRepositories: provider('bitbucket'),
      },
    },
  }),
}));

const sessionEnded = Object.assign(new Error('UNAUTHORIZED'), {
  data: { code: 'UNAUTHORIZED', httpStatus: 401, authRequired: true },
});

function failProviders(failures: Record<string, Error>): void {
  world.query.mockImplementation(options => {
    const failure = failures[options.queryKey[0] ?? ''];
    if (failure) {
      return Promise.reject(failure);
    }
    return Promise.resolve({ integrationInstalled: true, repositories: [] });
  });
}

function Harness({ organizationId }: { organizationId?: string }) {
  world.refresh = useNewSessionRepos({ organizationId }).refreshReposForceFresh;
  return null;
}

async function refreshRepositories(organizationId?: string): Promise<void> {
  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
  act(() => {
    renderer = TestRenderer.create(createElement(Harness, { organizationId }));
  });
  await act(async () => {
    await world.refresh?.();
  });
  act(() => {
    renderer?.unmount();
  });
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>(_resolve => {
    resolve = _resolve;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.mocked(toast.error).mockClear();
  world.announceForAccessibility.mockClear();
  world.query.mockReset();
  world.setQueryData.mockReset();
  setSignOutActive(false);
  bumpAuthEpoch();
});

describe('useNewSessionRepos refreshReposForceFresh', () => {
  it('shows one toast when GitHub and GitLab both fail', async () => {
    failProviders({ github: new Error('network'), gitlab: new Error('network') });
    await refreshRepositories();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(
      i18n.t('agentChat.newSession.couldNotRefreshRepositories'),
      undefined
    );
    expect(world.announceForAccessibility).toHaveBeenCalledTimes(1);
    expect(world.announceForAccessibility).toHaveBeenCalledWith(
      i18n.t('agentChat.newSession.couldNotRefreshRepositories')
    );
  });

  it('shows and announces the toast when only GitHub fails', async () => {
    failProviders({ github: new Error('network') });
    await refreshRepositories();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(world.announceForAccessibility).toHaveBeenCalledTimes(1);
    expect(world.announceForAccessibility).toHaveBeenCalledWith(
      i18n.t('agentChat.newSession.couldNotRefreshRepositories')
    );
  });

  it('shows no toast or announcement when the refresh failed because the session ended', async () => {
    failProviders({ github: sessionEnded, gitlab: sessionEnded });
    await refreshRepositories();
    expect(toast.error).not.toHaveBeenCalled();
    expect(world.announceForAccessibility).not.toHaveBeenCalled();
  });

  it('shows no toast or announcement when every provider refreshes', async () => {
    failProviders({});
    await refreshRepositories();
    expect(toast.error).not.toHaveBeenCalled();
    expect(world.announceForAccessibility).not.toHaveBeenCalled();
  });

  it('skips every provider cache write when sign-out starts in flight', async () => {
    const pending = deferred<unknown>();
    world.query.mockReturnValue(pending.promise);
    let refreshPromise: Promise<void> | undefined = undefined;
    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    act(() => {
      renderer = TestRenderer.create(createElement(Harness, { organizationId: 'org-1' }));
      refreshPromise = world.refresh?.();
    });
    await act(async () => {
      setSignOutActive(true);
      pending.resolve({ status: 'available', repositories: [] });
      await refreshPromise;
    });
    expect(world.setQueryData).not.toHaveBeenCalled();
    act(() => {
      renderer?.unmount();
    });
  });

  it('skips every provider cache write when the account switches in flight', async () => {
    const pending = deferred<unknown>();
    world.query.mockReturnValue(pending.promise);
    let refreshPromise: Promise<void> | undefined = undefined;
    let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
    act(() => {
      renderer = TestRenderer.create(createElement(Harness, { organizationId: 'org-1' }));
      refreshPromise = world.refresh?.();
    });
    await act(async () => {
      bumpAuthEpoch();
      pending.resolve({ status: 'available', repositories: [] });
      await refreshPromise;
    });
    expect(world.setQueryData).not.toHaveBeenCalled();
    act(() => {
      renderer?.unmount();
    });
  });
});
