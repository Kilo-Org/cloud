import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';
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
const mockSelectorListQueryOptions = jest.fn(
  (
    _input: unknown
  ): {
    queryKey: string[];
    queryFn: (context: { signal: AbortSignal }) => Promise<unknown>;
  } => ({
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
      queryOptions: () => ({
        queryKey: ['githubStatus'],
        queryFn: () => Promise.resolve({ connected: true }),
      }),
    },
    getGitLabStatus: {
      queryOptions: () => ({
        queryKey: ['gitlabStatus'],
        queryFn: () => Promise.resolve({ connected: false }),
      }),
    },
    getReviewConfig: {
      queryOptions: (_input: unknown) => ({
        queryKey: ['reviewConfig'],
        queryFn: () => Promise.resolve({ actionRequired: null }),
      }),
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
const mockSmartAppBannerItunes = jest.fn((path: string) => `banner:${path}`);
const mockIsLocalCodeReviewDevelopmentEnabled = jest.fn(() => false);
let mockIsInAutomatedTest = false;
let mockRscHeader: string | null = null;
const mockHeaders = jest.fn(async () => ({
  get: (name: string) => (name === 'rsc' ? mockRscHeader : null),
}));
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
    mockRscHeader = null;
    mockGetServerComponentUserOrRedirect.mockResolvedValue({
      auth: mockResolvedAuth,
      user: { id: 'user-1', google_user_name: 'Test User' },
    });
    mockCreateTRPCContext.mockResolvedValue({
      user: { id: 'user-1' },
      signedOrganizationId: '00000000-0000-4000-8000-000000000001',
    });
  });

  it('prefetches status, config, and models with the full signed-organization context and skips repositories', async () => {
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
    expect(mockSelectorListQueryOptions).toHaveBeenCalledWith({
      organizationId: undefined,
      audience: 'shared_services',
    });
    expect(hydratedQueryData(page, ['githubStatus'])).toEqual({ connected: true });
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
      initialPlatform: 'gitlab',
    });
    expect(hydratedQueryData(page, ['githubStatus'])).toBeUndefined();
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

  it('skips prefetch on RSC navigations while still rendering the client', async () => {
    mockRscHeader = '1';
    const PersonalReviewAgentPage = await loadPage();

    const page = await PersonalReviewAgentPage({
      searchParams: Promise.resolve({ platform: 'gitlab', success: 'connected' }),
    });

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
    expect(mockSelectorListQueryOptions).not.toHaveBeenCalled();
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
      initialPlatform: 'gitlab',
      successMessage: 'connected',
    });
  });

  it('runs the auth redirect before reading request headers on RSC navigations', async () => {
    mockRscHeader = '1';
    mockGetServerComponentUserOrRedirect.mockRejectedValue(new Error('redirect'));
    const PersonalReviewAgentPage = await loadPage();

    await expect(PersonalReviewAgentPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'redirect'
    );

    expect(mockHeaders).not.toHaveBeenCalled();
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
  });

  it('cancels in-flight prefetch queries when the timeout elapses', async () => {
    jest.useFakeTimers();
    try {
      let signalAborted = false;
      mockSelectorListQueryOptions.mockImplementationOnce(() => ({
        queryKey: ['models'],
        queryFn: ({ signal }: { signal: AbortSignal }) => {
          const { promise, reject } = Promise.withResolvers<unknown>();
          signal.addEventListener('abort', () => {
            signalAborted = true;
            reject(new Error('aborted'));
          });
          return promise;
        },
      }));
      const PersonalReviewAgentPage = await loadPage();
      const pagePromise = PersonalReviewAgentPage({ searchParams: Promise.resolve({}) });

      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;

      expect(signalAborted).toBe(true);
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryData(page, ['githubStatus'])).toEqual({ connected: true });
      expect(hydratedQueryData(page, ['models'])).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('reports a late context rejection after timeout without breaking render', async () => {
    jest.useFakeTimers();
    try {
      let rejectContext: (error: Error) => void = () => {};
      mockCreateTRPCContext.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectContext = reject;
          })
      );
      const PersonalReviewAgentPage = await loadPage();
      const pagePromise = PersonalReviewAgentPage({ searchParams: Promise.resolve({}) });

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;

      const lateError = new Error('late context failure');
      rejectContext(lateError);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCaptureException).toHaveBeenCalledWith(lateError);
      const client = collectElements(page).find(
        element => element.type === mockReviewAgentPageClient
      );
      expect(client?.props).toMatchObject({ userId: 'user-1' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not report expected auth refusals from prefetched queries', async () => {
    mockSelectorListQueryOptions.mockImplementationOnce(() => ({
      queryKey: ['models'],
      queryFn: () => Promise.reject(new TRPCError({ code: 'UNAUTHORIZED' })),
    }));
    const PersonalReviewAgentPage = await loadPage();

    const page = await PersonalReviewAgentPage({ searchParams: Promise.resolve({}) });

    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(hydratedQueryData(page, ['models'])).toBeUndefined();
    expect(hydratedQueryData(page, ['githubStatus'])).toEqual({ connected: true });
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
});
