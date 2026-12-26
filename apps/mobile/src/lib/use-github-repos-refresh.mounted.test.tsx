// Mounted regression for auth-transition fencing in useGitHubReposRefresh:
// a refresh or browser return that settles after sign-out or an account switch
// must not write repositories into the cache or report stale outcomes.

import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { act, TestRenderer } from '@/test/renderer';

import { useGitHubReposRefresh } from './use-github-repos-refresh';

type QueryOptions = { queryKey: string[] };

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((_resolve, _reject) => {
    resolve = _resolve;
    reject = _reject;
  });
  return { promise, resolve, reject };
}

const world = vi.hoisted(() => ({
  query: vi.fn<(options: QueryOptions) => Promise<unknown>>(),
  setQueryData: vi.fn(),
  appShellHandoffUrl: vi.fn<() => Promise<string>>(),
  openAuthorizationAndWaitForReturn: vi.fn<(url: string) => Promise<unknown>>(),
  reportLateLaunchFailure: vi.fn<(wait: unknown, handlers: { onFailure: () => void }) => void>(),
  refresh: null as (() => Promise<void>) | null,
  open: null as (() => Promise<void>) | null,
}));

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ query: world.query, setQueryData: world.setQueryData }),
}));

vi.mock('@/lib/app-shell-handoff', () => ({
  appShellHandoffUrl: world.appShellHandoffUrl,
}));

vi.mock('@/lib/pr-review/connect-gate-platform', () => ({
  openAuthorizationAndWaitForReturn: world.openAuthorizationAndWaitForReturn,
  reportLateLaunchFailure: world.reportLateLaunchFailure,
}));

vi.mock('@/lib/auth/trpc-unauthorized', () => ({
  isExpectedAuthFailure: () => false,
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
    },
    organizations: {
      cloudAgentNext: {
        listGitHubRepositories: provider('github'),
      },
    },
  }),
}));

function Harness() {
  const hook = useGitHubReposRefresh({ organizationId: undefined });
  world.refresh = hook.refreshReposForceFresh;
  world.open = hook.openGitHubIntegration;
  return null;
}

function mount() {
  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
  act(() => {
    renderer = TestRenderer.create(createElement(Harness));
  });
  return () => {
    act(() => {
      renderer?.unmount();
    });
  };
}

beforeEach(() => {
  vi.mocked(announcingToast.error).mockClear();
  world.query.mockReset();
  world.setQueryData.mockReset();
  world.appShellHandoffUrl.mockReset();
  world.openAuthorizationAndWaitForReturn.mockReset();
  world.reportLateLaunchFailure.mockReset();
  setSignOutActive(false);
  bumpAuthEpoch();
});

describe('useGitHubReposRefresh auth fencing', () => {
  it('writes the refreshed repositories while the auth epoch is current', async () => {
    const fresh = { integrationInstalled: true, repositories: [] };
    world.query.mockResolvedValue(fresh);
    const unmount = mount();
    await act(async () => {
      await world.refresh?.();
    });
    expect(world.setQueryData).toHaveBeenCalledTimes(1);
    expect(world.setQueryData).toHaveBeenCalledWith(['github'], fresh);
    unmount();
  });

  it('skips the cache write when sign-out starts while the refresh is in flight', async () => {
    const pending = deferred<unknown>();
    world.query.mockReturnValue(pending.promise);
    const unmount = mount();
    let refreshPromise: Promise<void> | undefined = undefined;
    act(() => {
      refreshPromise = world.refresh?.();
    });
    await act(async () => {
      setSignOutActive(true);
      pending.resolve({ integrationInstalled: false, repositories: [] });
      await refreshPromise;
    });
    expect(world.setQueryData).not.toHaveBeenCalled();
    unmount();
  });

  it('skips the cache write when the account switches while the refresh is in flight', async () => {
    const pending = deferred<unknown>();
    world.query.mockReturnValue(pending.promise);
    const unmount = mount();
    let refreshPromise: Promise<void> | undefined = undefined;
    act(() => {
      refreshPromise = world.refresh?.();
    });
    await act(async () => {
      bumpAuthEpoch();
      pending.resolve({ integrationInstalled: false, repositories: [] });
      await refreshPromise;
    });
    expect(world.setQueryData).not.toHaveBeenCalled();
    unmount();
  });

  it('does not query when sign-out is already active', async () => {
    setSignOutActive(true);
    const unmount = mount();
    await act(async () => {
      await world.refresh?.();
    });
    expect(world.query).not.toHaveBeenCalled();
    expect(world.setQueryData).not.toHaveBeenCalled();
    unmount();
  });

  it('swallows a stale rejection when the account switches in flight', async () => {
    const pending = deferred<unknown>();
    world.query.mockReturnValue(pending.promise);
    const unmount = mount();
    let refreshPromise: Promise<void> | undefined = undefined;
    act(() => {
      refreshPromise = world.refresh?.();
    });
    await act(async () => {
      bumpAuthEpoch();
      pending.reject(new Error('network'));
      await expect(refreshPromise).resolves.toBeUndefined();
    });
    expect(world.setQueryData).not.toHaveBeenCalled();
    unmount();
  });

  it('skips the browser-return refresh when sign-out starts during the hand-off', async () => {
    const url = deferred<string>();
    const wait = deferred<unknown>();
    world.appShellHandoffUrl.mockReturnValue(url.promise);
    world.openAuthorizationAndWaitForReturn.mockReturnValue(wait.promise);
    world.query.mockResolvedValue({ integrationInstalled: true, repositories: [] });
    const unmount = mount();
    let openPromise: Promise<void> | undefined = undefined;
    act(() => {
      openPromise = world.open?.();
    });
    await act(async () => {
      setSignOutActive(true);
      url.resolve('https://github.example.com');
      await Promise.resolve();
      wait.resolve({ settledByLaunch: true });
      await openPromise;
    });
    expect(world.openAuthorizationAndWaitForReturn).not.toHaveBeenCalled();
    expect(world.query).not.toHaveBeenCalled();
    expect(world.setQueryData).not.toHaveBeenCalled();
    expect(announcingToast.error).not.toHaveBeenCalled();
    unmount();
  });

  it('skips the browser-return refresh when the account switches in the browser wait', async () => {
    const url = deferred<string>();
    const wait = deferred<unknown>();
    world.appShellHandoffUrl.mockReturnValue(url.promise);
    world.openAuthorizationAndWaitForReturn.mockReturnValue(wait.promise);
    world.query.mockResolvedValue({ integrationInstalled: true, repositories: [] });
    const unmount = mount();
    let openPromise: Promise<void> | undefined = undefined;
    act(() => {
      openPromise = world.open?.();
    });
    await act(async () => {
      url.resolve('https://github.example.com');
      await Promise.resolve();
      bumpAuthEpoch();
      wait.resolve({ settledByLaunch: true });
      await openPromise;
    });
    expect(world.openAuthorizationAndWaitForReturn).toHaveBeenCalledTimes(1);
    expect(world.query).not.toHaveBeenCalled();
    expect(world.setQueryData).not.toHaveBeenCalled();
    expect(announcingToast.error).not.toHaveBeenCalled();
    unmount();
  });

  it('refreshes on browser return while the auth epoch is current', async () => {
    const fresh = { integrationInstalled: true, repositories: [] };
    world.appShellHandoffUrl.mockResolvedValue('https://github.example.com');
    world.openAuthorizationAndWaitForReturn.mockResolvedValue({ settledByLaunch: true });
    world.query.mockResolvedValue(fresh);
    const unmount = mount();
    await act(async () => {
      await world.open?.();
    });
    expect(world.query).toHaveBeenCalledTimes(1);
    expect(world.setQueryData).toHaveBeenCalledWith(['github'], fresh);
    unmount();
  });

  it('announces a GitHub connect failure to assistive technologies', async () => {
    world.appShellHandoffUrl.mockRejectedValue(new Error('network'));
    const unmount = mount();
    await act(async () => {
      await world.open?.();
    });
    expect(announcingToast.error).toHaveBeenCalledWith(
      i18n.t('codeReviewer.providerConnect.githubError')
    );
    unmount();
  });

  it('announces a late browser-launch failure to assistive technologies', async () => {
    world.appShellHandoffUrl.mockResolvedValue('https://github.example.com');
    world.openAuthorizationAndWaitForReturn.mockResolvedValue({ settledByLaunch: false });
    world.reportLateLaunchFailure.mockImplementation((_wait, handlers) => {
      handlers.onFailure();
    });
    world.query.mockResolvedValue({ integrationInstalled: true, repositories: [] });
    const unmount = mount();
    await act(async () => {
      await world.open?.();
    });
    expect(announcingToast.error).toHaveBeenCalledWith(
      i18n.t('codeReviewer.providerConnect.githubError')
    );
    unmount();
  });

  it('announces a post-connect repository refresh failure to assistive technologies', async () => {
    world.appShellHandoffUrl.mockResolvedValue('https://github.example.com');
    world.openAuthorizationAndWaitForReturn.mockResolvedValue({ settledByLaunch: true });
    world.query.mockRejectedValue(new Error('network'));
    const unmount = mount();
    await act(async () => {
      await world.open?.();
    });
    expect(announcingToast.error).toHaveBeenCalledWith(
      i18n.t('agentChat.newSession.couldNotRefreshRepositories')
    );
    unmount();
  });
});
