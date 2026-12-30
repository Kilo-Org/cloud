import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const REVIEW_ID = '00000000-0000-0000-0000-000000000000';
const QUERY_KEY = ['codeReviews', 'get', { reviewId: REVIEW_ID }];
const STREAM_QUERY_KEY = ['codeReviews', 'getReviewStreamInfo', { reviewId: REVIEW_ID }];
const REVIEW_DETAIL_DATA = {
  success: true,
  review: { id: REVIEW_ID },
  attempts: [],
  tokenUsage: { input: 0, output: 0, cached: 0 },
};
const STREAM_INFO_DATA = {
  success: true,
  cloudAgentSessionId: '00000000-0000-4000-8000-000000000001',
  status: 'running',
  agentVersion: 'v2',
};

const mockGetUserFromAuthOrRedirect =
  jest.fn<(path?: string) => Promise<{ id: string; google_user_name: string }>>();
const mockCreateTRPCContext = jest.fn<() => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockHeaders = jest.fn<() => Promise<Headers>>();
const mockCodeReviewDetailClient = jest.fn((_props: { reviewId: string }) => null);
type MockQueryOptions = {
  queryKey: readonly unknown[];
  queryFn: (context: { signal: AbortSignal }) => Promise<unknown>;
};
const defaultGetQueryOptions = (_input: { reviewId: string }): MockQueryOptions => ({
  queryKey: QUERY_KEY,
  queryFn: () => Promise.resolve(REVIEW_DETAIL_DATA),
});
const defaultStreamInfoQueryOptions = (_input: {
  reviewId: string;
  attemptId?: string;
}): MockQueryOptions => ({
  queryKey: STREAM_QUERY_KEY,
  queryFn: () => Promise.resolve(STREAM_INFO_DATA),
});
type LoadedResultPart = { success: boolean; [key: string]: unknown };
type LoadedDetailResult = {
  detail: LoadedResultPart;
  streamInfo: LoadedResultPart;
};
let detailQueryFnCalls = 0;
let streamQueryFnCalls = 0;
const mockGetQueryOptions = jest.fn((input: { reviewId: string }): MockQueryOptions => ({
  ...defaultGetQueryOptions(input),
  queryFn: () => {
    detailQueryFnCalls += 1;
    return Promise.resolve(REVIEW_DETAIL_DATA);
  },
}));
const mockGetStreamInfoQueryOptions = jest.fn(
  (input: { reviewId: string; attemptId?: string }): MockQueryOptions => ({
    ...defaultStreamInfoQueryOptions(input),
    queryFn: () => {
      streamQueryFnCalls += 1;
      return Promise.resolve(STREAM_INFO_DATA);
    },
  })
);
const mockLoadCodeReviewDetailWithStreamInfo =
  jest.fn<(ctx: Record<string, unknown>, reviewId: string) => Promise<LoadedDetailResult>>();
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  codeReviews: {
    get: {
      queryOptions: mockGetQueryOptions,
    },
    getReviewStreamInfo: {
      queryOptions: mockGetStreamInfoQueryOptions,
    },
  },
}));

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('next/headers', () => ({ headers: mockHeaders }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@/routers/code-reviews/code-reviews-router', () => ({
  loadCodeReviewDetailWithStreamInfo: (...args: [Record<string, unknown>, string]) =>
    mockLoadCodeReviewDetailWithStreamInfo(...args),
}));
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

type PageElementProps = { children?: React.ReactNode; state?: unknown } & Record<string, unknown>;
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

function dehydratedQueryKeys(node: React.ReactNode): unknown[][] {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  const state = boundary.props.state as { queries?: { queryKey: unknown[] }[] };
  return (state.queries ?? []).map(query => query.queryKey);
}

async function loadPage() {
  return (await import('./page')).default;
}

async function renderPage() {
  const Page = await loadPage();
  return Page({ params: Promise.resolve({ reviewId: REVIEW_ID }) });
}

describe('CodeReviewDetailPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserFromAuthOrRedirect.mockResolvedValue({
      id: 'user-1',
      google_user_name: 'Test User',
    });
    mockHeaders.mockResolvedValue(new Headers());
    mockCreateTRPCContext.mockResolvedValue({
      user: { id: 'user-1' },
      signedOrganizationId: '00000000-0000-0000-0000-000000000000',
    });
    detailQueryFnCalls = 0;
    streamQueryFnCalls = 0;
    mockGetQueryOptions.mockImplementation((input: { reviewId: string }) => ({
      ...defaultGetQueryOptions(input),
      queryFn: () => {
        detailQueryFnCalls += 1;
        return Promise.resolve(REVIEW_DETAIL_DATA);
      },
    }));
    mockGetStreamInfoQueryOptions.mockImplementation(
      (input: { reviewId: string; attemptId?: string }) => ({
        ...defaultStreamInfoQueryOptions(input),
        queryFn: () => {
          streamQueryFnCalls += 1;
          return Promise.resolve(STREAM_INFO_DATA);
        },
      })
    );
    mockLoadCodeReviewDetailWithStreamInfo.mockResolvedValue({
      detail: REVIEW_DETAIL_DATA,
      streamInfo: STREAM_INFO_DATA,
    });
  });

  it('loads detail and stream metadata once and hydrates both queries', async () => {
    const page = await renderPage();

    expect(mockGetUserFromAuthOrRedirect).toHaveBeenCalledWith(
      `/users/sign_in?callbackPath=/code-reviews/${REVIEW_ID}`
    );
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCOptionsProxy).toHaveBeenCalledWith(
      expect.objectContaining({
        router: {},
        ctx: expect.objectContaining({
          user: { id: 'user-1' },
          signedOrganizationId: '00000000-0000-0000-0000-000000000000',
        }),
        queryClient: expect.any(QueryClient),
      })
    );
    expect(mockLoadCodeReviewDetailWithStreamInfo).toHaveBeenCalledTimes(1);
    expect(mockLoadCodeReviewDetailWithStreamInfo).toHaveBeenCalledWith(
      expect.objectContaining({ user: { id: 'user-1' } }),
      REVIEW_ID
    );
    expect(mockGetQueryOptions).toHaveBeenCalledWith({ reviewId: REVIEW_ID });
    expect(mockGetStreamInfoQueryOptions).toHaveBeenCalledWith({ reviewId: REVIEW_ID });
    expect(detailQueryFnCalls).toBe(0);
    expect(streamQueryFnCalls).toBe(0);
    expect(hydratedQueryData(page, QUERY_KEY)).toEqual(REVIEW_DETAIL_DATA);
    expect(hydratedQueryData(page, STREAM_QUERY_KEY)).toEqual(STREAM_INFO_DATA);
    const dehydratedKeys = dehydratedQueryKeys(page);
    expect(dehydratedKeys).toHaveLength(2);
    expect(dehydratedKeys).toEqual(expect.arrayContaining([QUERY_KEY, STREAM_QUERY_KEY]));
    const client = collectElements(page).find(
      element => element.type === mockCodeReviewDetailClient
    );
    expect(client?.props).toMatchObject({ reviewId: REVIEW_ID });
  });

  it('skips the prefetch on RSC navigations that re-render the page', async () => {
    mockHeaders.mockResolvedValue(new Headers({ rsc: '1' }));

    const page = await renderPage();

    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockLoadCodeReviewDetailWithStreamInfo).not.toHaveBeenCalled();
    expect(mockGetQueryOptions).not.toHaveBeenCalled();
    expect(mockGetStreamInfoQueryOptions).not.toHaveBeenCalled();
    expect(hydratedQueryData(page, QUERY_KEY)).toBeUndefined();
    expect(collectElements(page).some(element => element.type === mockCodeReviewDetailClient)).toBe(
      true
    );
  });

  it('redirects on unauthenticated requests before creating a tRPC context', async () => {
    mockGetUserFromAuthOrRedirect.mockRejectedValueOnce(new Error('NEXT_REDIRECT'));

    await expect(renderPage()).rejects.toThrow('NEXT_REDIRECT');
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockLoadCodeReviewDetailWithStreamInfo).not.toHaveBeenCalled();
    expect(mockGetQueryOptions).not.toHaveBeenCalled();
  });

  it('rejects malformed review ids before loading detail and suppresses the refusal', async () => {
    const Page = await loadPage();
    const page = await Page({ params: Promise.resolve({ reviewId: 'not-a-uuid' }) });

    expect(mockLoadCodeReviewDetailWithStreamInfo).not.toHaveBeenCalled();
    expect(mockGetQueryOptions).not.toHaveBeenCalled();
    expect(mockGetStreamInfoQueryOptions).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(hydratedQueryData(page, QUERY_KEY)).toBeUndefined();
    expect(hydratedQueryData(page, STREAM_QUERY_KEY)).toBeUndefined();
  });

  it('evicts transient { success: false } results before dehydration', async () => {
    mockLoadCodeReviewDetailWithStreamInfo.mockResolvedValue({
      detail: { success: false, error: 'transient failure' },
      streamInfo: { success: false, error: 'transient failure' },
    });

    const page = await renderPage();

    expect(hydratedQueryData(page, QUERY_KEY)).toBeUndefined();
    expect(hydratedQueryData(page, STREAM_QUERY_KEY)).toBeUndefined();
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(collectElements(page).some(element => element.type === mockCodeReviewDetailClient)).toBe(
      true
    );
  });

  it('reports unexpected prefetch errors to Sentry but still renders the client', async () => {
    mockLoadCodeReviewDetailWithStreamInfo.mockRejectedValue(new Error('database unavailable'));

    const page = await renderPage();

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(collectElements(page).some(element => element.type === mockCodeReviewDetailClient)).toBe(
      true
    );
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'BAD_REQUEST'] as const)(
    'does not report expected %s refusals to Sentry',
    async code => {
      mockLoadCodeReviewDetailWithStreamInfo.mockRejectedValue(new TRPCError({ code }));

      const page = await renderPage();

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryData(page, QUERY_KEY)).toBeUndefined();
      expect(hydratedQueryData(page, STREAM_QUERY_KEY)).toBeUndefined();
    }
  );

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
      const Page = await loadPage();
      const pagePromise = Page({ params: Promise.resolve({ reviewId: REVIEW_ID }) });

      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;
      resolveContext({ user: { id: 'user-1' } });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockLoadCodeReviewDetailWithStreamInfo).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryData(page, QUERY_KEY)).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not hydrate a prefetch that resolves after the timeout', async () => {
    jest.useFakeTimers();
    try {
      let resolveLoad: (result: LoadedDetailResult) => void = () => {};
      mockLoadCodeReviewDetailWithStreamInfo.mockImplementation(
        () =>
          new Promise<LoadedDetailResult>(resolve => {
            resolveLoad = resolve;
          })
      );
      const Page = await loadPage();
      const pagePromise = Page({ params: Promise.resolve({ reviewId: REVIEW_ID }) });

      await jest.advanceTimersByTimeAsync(0);
      expect(mockLoadCodeReviewDetailWithStreamInfo).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;
      resolveLoad({ detail: REVIEW_DETAIL_DATA, streamInfo: STREAM_INFO_DATA });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryData(page, QUERY_KEY)).toBeUndefined();
      expect(hydratedQueryData(page, STREAM_QUERY_KEY)).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('reports a context rejection that arrives after the timeout without breaking the page', async () => {
    jest.useFakeTimers();
    try {
      let rejectContext: (error: Error) => void = () => {};
      mockCreateTRPCContext.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectContext = reject;
          })
      );
      const Page = await loadPage();
      const pagePromise = Page({ params: Promise.resolve({ reviewId: REVIEW_ID }) });

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;
      rejectContext(new Error('late context failure'));
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(
        collectElements(page).some(element => element.type === mockCodeReviewDetailClient)
      ).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
