import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const REVIEW_ID = '00000000-0000-0000-0000-000000000000';
const REVIEW_DATA = {
  success: true,
  review: { id: REVIEW_ID, status: 'completed' },
};

const mockGetUserFromAuthOrRedirect = jest.fn<(path?: string) => Promise<{ id: string }>>();
const mockCreateTRPCContext = jest.fn<() => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockCodeReviewDetailClient = jest.fn((_props: { reviewId: string }) => null);

const defaultGetQueryOptions = (input: { reviewId: string }) => ({
  queryKey: ['codeReviews', 'get', input],
  queryFn: (_context: { signal: AbortSignal }) => Promise.resolve(REVIEW_DATA),
});
const mockGetQueryOptions = jest.fn(defaultGetQueryOptions);
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  codeReviews: {
    get: { queryOptions: mockGetQueryOptions },
  },
}));

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: mockGetUserFromAuthOrRedirect,
}));
jest.mock('./CodeReviewDetailClient', () => ({
  CodeReviewDetailClient: mockCodeReviewDetailClient,
}));

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type PageElementProps = {
  children?: React.ReactNode;
  state?: unknown;
} & Record<string, unknown>;
type PageElement = React.ReactElement<PageElementProps>;

function collectElements(node: React.ReactNode): PageElement[] {
  if (!React.isValidElement<PageElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

function hydratedQueryData(node: React.ReactNode, key: readonly unknown[]): unknown {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  const client = new QueryClient();
  hydrate(client, boundary.props.state as Parameters<typeof hydrate>[1]);
  const data = client.getQueryData(key);
  client.clear();
  return data;
}

async function loadPage() {
  return (await import('./page')).default;
}

async function renderPage() {
  const Page = await loadPage();
  return await Page({ params: Promise.resolve({ reviewId: REVIEW_ID }) });
}

describe('CodeReviewDetailPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserFromAuthOrRedirect.mockResolvedValue({ id: 'user-1' });
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
  });

  it('prefetches and hydrates the review detail on first render', async () => {
    const content = await renderPage();

    expect(mockGetUserFromAuthOrRedirect).toHaveBeenCalledWith(
      `/users/sign_in?callbackPath=/code-reviews/${REVIEW_ID}`
    );
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCOptionsProxy).toHaveBeenCalledWith(
      expect.objectContaining({
        router: {},
        ctx: { user: { id: 'user-1' } },
        queryClient: expect.any(QueryClient),
      })
    );
    expect(mockGetQueryOptions).toHaveBeenCalledWith({ reviewId: REVIEW_ID });
    expect(hydratedQueryData(content, ['codeReviews', 'get', { reviewId: REVIEW_ID }])).toEqual(
      REVIEW_DATA
    );
    const client = collectElements(content).find(
      element => element.type === mockCodeReviewDetailClient
    );
    expect(client?.props).toMatchObject({ reviewId: REVIEW_ID });
  });

  it('clears the server query cache after snapshotting the dehydrated state', async () => {
    let serverQueryClient: QueryClient | undefined;
    mockCreateTRPCOptionsProxy.mockImplementationOnce((args: unknown) => {
      serverQueryClient = (args as { queryClient: QueryClient }).queryClient;
      return { codeReviews: { get: { queryOptions: mockGetQueryOptions } } };
    });

    const content = await renderPage();

    expect(serverQueryClient?.getQueryCache().getAll()).toHaveLength(0);
    expect(hydratedQueryData(content, ['codeReviews', 'get', { reviewId: REVIEW_ID }])).toEqual(
      REVIEW_DATA
    );
  });

  it('redirects before starting any prefetch work', async () => {
    mockGetUserFromAuthOrRedirect.mockRejectedValue(new Error('NEXT_REDIRECT'));

    await expect(renderPage()).rejects.toThrow('NEXT_REDIRECT');

    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockGetQueryOptions).not.toHaveBeenCalled();
  });

  it('renders the client without hydration when prefetch fails unexpectedly', async () => {
    mockGetQueryOptions.mockImplementationOnce((input: { reviewId: string }) => ({
      queryKey: ['codeReviews', 'get', input],
      queryFn: () => Promise.reject(new Error('backend unavailable')),
    }));
    const content = await renderPage();

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(
      collectElements(content).some(element => element.type === mockCodeReviewDetailClient)
    ).toBe(true);
    expect(
      hydratedQueryData(content, ['codeReviews', 'get', { reviewId: REVIEW_ID }])
    ).toBeUndefined();
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'BAD_REQUEST'] as const)(
    'does not report expected %s errors to Sentry',
    async code => {
      mockGetQueryOptions.mockImplementationOnce((input: { reviewId: string }) => ({
        queryKey: ['codeReviews', 'get', input],
        queryFn: () => Promise.reject(new TRPCError({ code })),
      }));
      const content = await renderPage();

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(
        collectElements(content).some(element => element.type === mockCodeReviewDetailClient)
      ).toBe(true);
      expect(
        hydratedQueryData(content, ['codeReviews', 'get', { reviewId: REVIEW_ID }])
      ).toBeUndefined();
    }
  );

  it.each(['INTERNAL_SERVER_ERROR', 'SERVICE_UNAVAILABLE'] as const)(
    'reports unexpected %s errors to Sentry',
    async code => {
      mockGetQueryOptions.mockImplementationOnce((input: { reviewId: string }) => ({
        queryKey: ['codeReviews', 'get', input],
        queryFn: () => Promise.reject(new TRPCError({ code })),
      }));

      await renderPage();

      expect(mockCaptureException).toHaveBeenCalledTimes(1);
    }
  );

  it('skips the query when the deadline elapses before context resolves', async () => {
    jest.useFakeTimers();
    try {
      let resolveContext: (ctx: Record<string, unknown>) => void = () => {};
      mockCreateTRPCContext.mockImplementation(
        () =>
          new Promise(resolve => {
            resolveContext = resolve;
          })
      );
      const contentPromise = renderPage();

      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;
      resolveContext({ user: { id: 'user-1' } });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockGetQueryOptions).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(
        hydratedQueryData(content, ['codeReviews', 'get', { reviewId: REVIEW_ID }])
      ).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('cancels timed-out prefetches without reporting cancellation errors', async () => {
    jest.useFakeTimers();
    try {
      let aborted = false;
      mockGetQueryOptions.mockImplementationOnce((input: { reviewId: string }) => ({
        queryKey: ['codeReviews', 'get', input],
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('aborted'));
            });
          }),
      }));
      const contentPromise = renderPage();

      await jest.advanceTimersByTimeAsync(0);
      expect(mockGetQueryOptions).toHaveBeenCalledWith({ reviewId: REVIEW_ID });

      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;
      await jest.advanceTimersByTimeAsync(0);

      expect(aborted).toBe(true);
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(
        hydratedQueryData(content, ['codeReviews', 'get', { reviewId: REVIEW_ID }])
      ).toBeUndefined();
      expect(
        collectElements(content).some(element => element.type === mockCodeReviewDetailClient)
      ).toBe(true);
    } finally {
      mockGetQueryOptions.mockImplementation(defaultGetQueryOptions);
      jest.useRealTimers();
    }
  });

  it('catches a context rejection that arrives after the timeout', async () => {
    jest.useFakeTimers();
    try {
      let rejectContext: (error: Error) => void = () => {};
      mockCreateTRPCContext.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectContext = reject;
          })
      );
      const contentPromise = renderPage();

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;
      rejectContext(new Error('late context failure'));
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(
        collectElements(content).some(element => element.type === mockCodeReviewDetailClient)
      ).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
