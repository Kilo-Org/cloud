import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockResolvedAuth = {
  user: { id: 'user-1', google_user_name: 'Test User' },
  authFailedResponse: null,
};
const mockGetServerComponentUserOrRedirect = jest.fn<
  (path?: string) => Promise<{
    auth: typeof mockResolvedAuth;
    user: { id: string; google_user_name: string };
  }>
>();
const mockCreateTRPCContext =
  jest.fn<(opts?: { resolvedAuth?: unknown }) => Promise<Record<string, unknown>>>();
const mockListGitHubRepositoriesQueryOptions = jest.fn(() => {
  throw new Error('repository prefetch should not run');
});
const mockListGitLabRepositoriesQueryOptions = jest.fn(() => {
  throw new Error('repository prefetch should not run');
});
type PrefetchQueryOptions = { trpc?: { abortOnUnmount?: boolean } };
type MockQueryOptions = {
  queryKey: string[];
  queryFn: (context: { signal: AbortSignal }) => Promise<unknown>;
};

const mockGetGitHubStatusQueryOptions = jest.fn(
  (_input?: unknown, _options?: PrefetchQueryOptions): MockQueryOptions => ({
    queryKey: ['githubStatus'],
    queryFn: () => Promise.resolve({ connected: true }),
  })
);
const mockGetGitLabStatusQueryOptions = jest.fn(
  (_input?: unknown, _options?: PrefetchQueryOptions): MockQueryOptions => ({
    queryKey: ['gitlabStatus'],
    queryFn: () => Promise.resolve({ connected: false }),
  })
);
const mockGetReviewConfigQueryOptions = jest.fn(
  (_input: unknown, _options?: PrefetchQueryOptions): MockQueryOptions => ({
    queryKey: ['reviewConfig'],
    queryFn: () => Promise.resolve({ actionRequired: null }),
  })
);
const mockSelectorListQueryOptions = jest.fn(
  (_input: unknown, _options?: PrefetchQueryOptions): MockQueryOptions => ({
    queryKey: ['models'],
    queryFn: () => Promise.resolve({ data: [] }),
  })
);
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  models: {
    selectorList: {
      queryOptions: mockSelectorListQueryOptions,
    },
  },
  personalReviewAgent: {
    getGitHubStatus: {
      queryOptions: mockGetGitHubStatusQueryOptions,
    },
    getGitLabStatus: {
      queryOptions: mockGetGitLabStatusQueryOptions,
    },
    getReviewConfig: {
      queryOptions: mockGetReviewConfigQueryOptions,
    },
    listGitHubRepositories: {
      queryOptions: mockListGitHubRepositoriesQueryOptions,
    },
    listGitLabRepositories: {
      queryOptions: mockListGitLabRepositoriesQueryOptions,
    },
  },
}));
const mockCaptureException = jest.fn();
const mockHeaders = jest.fn<() => Promise<Headers>>();
const mockSmartAppBannerItunes = jest.fn((path: string) => `banner:${path}`);
const mockIsLocalCodeReviewDevelopmentEnabled = jest.fn(() => false);
let mockIsInAutomatedTest = false;
const mockReviewAgentPageClient = jest.fn(() => null);

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type PageElementProps = { children?: React.ReactNode; state?: unknown } & Record<string, unknown>;
type PageElement = React.ReactElement<PageElementProps>;

function collectElements(node: React.ReactNode): PageElement[] {
  if (!React.isValidElement<PageElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

function hydratedQueryData(node: React.ReactNode, key: string[]): unknown {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  const client = new QueryClient();
  hydrate(client, boundary.props.state as Parameters<typeof hydrate>[1]);
  const data = client.getQueryData(key);
  client.clear();
  return data;
}

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('next/headers', () => ({ headers: mockHeaders }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));
jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentUserOrRedirect: mockGetServerComponentUserOrRedirect,
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isLocalCodeReviewDevelopmentEnabled: mockIsLocalCodeReviewDevelopmentEnabled,
  get IS_IN_AUTOMATED_TEST() {
    return mockIsInAutomatedTest;
  },
}));
jest.mock('@/lib/smart-app-banner', () => ({
  smartAppBannerItunes: mockSmartAppBannerItunes,
}));
jest.mock('./ReviewAgentPageClient', () => ({
  ReviewAgentPageClient: mockReviewAgentPageClient,
}));

// The jest.mock factories read those mock bindings, which initialize after a
// static import would evaluate the page module, so load the page lazily.
async function loadPage() {
  return (await import('./page')).default;
}

describe('PersonalReviewAgentPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsLocalCodeReviewDevelopmentEnabled.mockReturnValue(false);
    mockIsInAutomatedTest = false;
    mockHeaders.mockResolvedValue(new Headers());
    mockGetServerComponentUserOrRedirect.mockResolvedValue({
      auth: mockResolvedAuth,
      user: { id: 'user-1', google_user_name: 'Test User' },
    });
    mockCreateTRPCContext.mockResolvedValue({
      user: { id: 'user-1' },
      signedOrganizationId: '00000000-0000-4000-8000-000000000001',
    });
  });

  it('prefetches the active provider status, config, and models with the full signed-organization context and skips repositories', async () => {
    const PersonalReviewAgentPage = await loadPage();
    const page = await PersonalReviewAgentPage({ searchParams: Promise.resolve({}) });

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledTimes(1);
    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith(
      '/users/sign_in?callbackPath=/code-reviews'
    );
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: mockResolvedAuth });
    expect(mockCreateTRPCOptionsProxy).toHaveBeenCalledWith(
      expect.objectContaining({
        router: {},
        ctx: expect.objectContaining({
          user: { id: 'user-1' },
          signedOrganizationId: '00000000-0000-4000-8000-000000000001',
        }),
        queryClient: expect.any(QueryClient),
      })
    );
    expect(mockListGitHubRepositoriesQueryOptions).not.toHaveBeenCalled();
    expect(mockListGitLabRepositoriesQueryOptions).not.toHaveBeenCalled();
    const prefetchOptions = { trpc: { abortOnUnmount: true } };
    expect(mockGetGitHubStatusQueryOptions).toHaveBeenCalledWith(undefined, prefetchOptions);
    expect(mockGetGitLabStatusQueryOptions).not.toHaveBeenCalled();
    expect(mockGetReviewConfigQueryOptions).toHaveBeenCalledWith(
      { platform: 'github' },
      prefetchOptions
    );
    expect(mockSelectorListQueryOptions).toHaveBeenCalledWith(
      { organizationId: undefined, audience: 'shared_services' },
      prefetchOptions
    );
    expect(hydratedQueryData(page, ['githubStatus'])).toEqual({ connected: true });
    expect(hydratedQueryData(page, ['gitlabStatus'])).toBeUndefined();
    expect(hydratedQueryData(page, ['reviewConfig'])).toEqual({ actionRequired: null });
    expect(hydratedQueryData(page, ['models'])).toEqual({ data: [] });
  });

  it('prefetches only the GitLab status when the GitLab platform is requested', async () => {
    const PersonalReviewAgentPage = await loadPage();
    const page = await PersonalReviewAgentPage({
      searchParams: Promise.resolve({ platform: 'gitlab' }),
    });

    expect(mockGetGitHubStatusQueryOptions).not.toHaveBeenCalled();
    expect(mockGetGitLabStatusQueryOptions).toHaveBeenCalledWith(undefined, {
      trpc: { abortOnUnmount: true },
    });
    expect(hydratedQueryData(page, ['githubStatus'])).toBeUndefined();
    expect(hydratedQueryData(page, ['gitlabStatus'])).toEqual({ connected: false });
    expect(hydratedQueryData(page, ['reviewConfig'])).toEqual({ actionRequired: null });
    expect(hydratedQueryData(page, ['models'])).toEqual({ data: [] });
  });

  it('renders the page without hydration when the prefetch context fails', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('context unavailable'));
    const PersonalReviewAgentPage = await loadPage();
    const page = await PersonalReviewAgentPage({
      searchParams: Promise.resolve({ platform: 'gitlab' }),
    });

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    const client = collectElements(page).find(
      element => element.type === mockReviewAgentPageClient
    );
    expect(client?.props).toMatchObject({
      userId: 'user-1',
      userName: 'Test User',
    });
    expect(hydratedQueryData(page, ['githubStatus'])).toBeUndefined();
  });

  it('skips the prefetch on RSC navigations that re-render the page', async () => {
    mockHeaders.mockResolvedValue(new Headers({ rsc: '1' }));
    const PersonalReviewAgentPage = await loadPage();
    const page = await PersonalReviewAgentPage({
      searchParams: Promise.resolve({ success: 'saved' }),
    });

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
    expect(mockSelectorListQueryOptions).not.toHaveBeenCalled();
    expect(mockListGitHubRepositoriesQueryOptions).not.toHaveBeenCalled();
    expect(mockListGitLabRepositoriesQueryOptions).not.toHaveBeenCalled();
    expect(hydratedQueryData(page, ['githubStatus'])).toBeUndefined();
    expect(hydratedQueryData(page, ['gitlabStatus'])).toBeUndefined();
    expect(hydratedQueryData(page, ['reviewConfig'])).toBeUndefined();
    expect(hydratedQueryData(page, ['models'])).toBeUndefined();
    const client = collectElements(page).find(
      element => element.type === mockReviewAgentPageClient
    );
    expect(client?.props).toMatchObject({
      userId: 'user-1',
      userName: 'Test User',
      successMessage: 'saved',
    });
  });

  it('disables the local Code Reviewer bypass in automated fake-login sessions', async () => {
    mockIsLocalCodeReviewDevelopmentEnabled.mockReturnValue(true);
    const PersonalReviewAgentPage = await loadPage();

    const localPage = await PersonalReviewAgentPage({ searchParams: Promise.resolve({}) });
    const localClient = collectElements(localPage).find(
      element => element.type === mockReviewAgentPageClient
    );
    expect(localClient?.props).toMatchObject({ localCodeReviewDevelopmentEnabled: true });

    mockIsInAutomatedTest = true;
    const automatedPage = await PersonalReviewAgentPage({ searchParams: Promise.resolve({}) });
    const automatedClient = collectElements(automatedPage).find(
      element => element.type === mockReviewAgentPageClient
    );
    expect(automatedClient?.props).toMatchObject({ localCodeReviewDevelopmentEnabled: false });
  });

  it('skips prefetch when the timeout elapses before the context resolves', async () => {
    jest.useFakeTimers();
    try {
      let resolveContext: (ctx: Record<string, unknown>) => void = () => {};
      mockCreateTRPCContext.mockImplementation(
        () =>
          new Promise(resolve => {
            resolveContext = resolve;
          })
      );
      const PersonalReviewAgentPage = await loadPage();
      const pagePromise = PersonalReviewAgentPage({ searchParams: Promise.resolve({}) });

      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;
      resolveContext({ user: { id: 'user-1' } });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryData(page, ['githubStatus'])).toBeUndefined();
      expect(hydratedQueryData(page, ['gitlabStatus'])).toBeUndefined();
      expect(hydratedQueryData(page, ['reviewConfig'])).toBeUndefined();
      expect(hydratedQueryData(page, ['models'])).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('forwards abortOnUnmount to all prefetched queries', async () => {
    const PersonalReviewAgentPage = await loadPage();
    await PersonalReviewAgentPage({ searchParams: Promise.resolve({}) });

    const prefetchOptions = { trpc: { abortOnUnmount: true } };
    const calls = [
      mockGetGitHubStatusQueryOptions,
      mockGetReviewConfigQueryOptions,
      mockSelectorListQueryOptions,
    ];
    expect(calls).toHaveLength(3);
    for (const mock of calls) {
      expect(mock).toHaveBeenCalledTimes(1);
      expect(mock.mock.calls[0]?.[1]).toEqual(prefetchOptions);
    }
    expect(mockGetGitLabStatusQueryOptions).not.toHaveBeenCalled();
  });

  it('cancels in-flight queries on timeout while keeping settled queries hydrated', async () => {
    jest.useFakeTimers();
    try {
      let signalAborted = false;
      mockGetGitHubStatusQueryOptions.mockReturnValueOnce({
        queryKey: ['githubStatus'],
        queryFn: ({ signal }) => {
          const { promise, reject } = Promise.withResolvers<unknown>();
          signal.addEventListener('abort', () => {
            signalAborted = true;
            reject(new Error('aborted'));
          });
          return promise;
        },
      });
      mockGetReviewConfigQueryOptions.mockReturnValueOnce({
        queryKey: ['reviewConfig'],
        queryFn: () => Promise.resolve({ actionRequired: null }),
      });
      mockSelectorListQueryOptions.mockReturnValueOnce({
        queryKey: ['models'],
        queryFn: () => Promise.resolve({ data: [] }),
      });
      const PersonalReviewAgentPage = await loadPage();
      const pagePromise = PersonalReviewAgentPage({ searchParams: Promise.resolve({}) });

      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreateTRPCOptionsProxy).toHaveBeenCalledTimes(1);
      expect(signalAborted).toBe(false);

      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;

      expect(signalAborted).toBe(true);
      expect(hydratedQueryData(page, ['githubStatus'])).toBeUndefined();
      expect(hydratedQueryData(page, ['reviewConfig'])).toEqual({ actionRequired: null });
      expect(hydratedQueryData(page, ['models'])).toEqual({ data: [] });
      expect(hydratedQueryData(page, ['gitlabStatus'])).toBeUndefined();
      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('reports a genuine query failure that settles before a sibling times out', async () => {
    jest.useFakeTimers();
    try {
      const failure = new Error('github status failed');
      mockGetGitHubStatusQueryOptions.mockReturnValueOnce({
        queryKey: ['githubStatus'],
        queryFn: () => Promise.reject(failure),
      });
      mockGetReviewConfigQueryOptions.mockReturnValueOnce({
        queryKey: ['reviewConfig'],
        queryFn: ({ signal }) => {
          const { promise, reject } = Promise.withResolvers<unknown>();
          signal.addEventListener('abort', () => reject(new Error('aborted')));
          return promise;
        },
      });
      mockSelectorListQueryOptions.mockReturnValueOnce({
        queryKey: ['models'],
        queryFn: () => Promise.resolve({ data: [] }),
      });
      const PersonalReviewAgentPage = await loadPage();
      const pagePromise = PersonalReviewAgentPage({ searchParams: Promise.resolve({}) });

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      await pagePromise;

      expect(mockCaptureException).toHaveBeenCalledWith(failure);
    } finally {
      jest.useRealTimers();
    }
  });
});
