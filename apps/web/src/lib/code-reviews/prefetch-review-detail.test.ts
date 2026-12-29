import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';

async function loadCreateReviewDetailQueryClient() {
  return (await import('./prefetch-review-detail')).createReviewDetailQueryClient;
}

const REVIEW_ID = '00000000-0000-4000-8000-000000000001';
const DETAIL_KEY = ['codeReviews', 'get', { reviewId: REVIEW_ID }];
const STREAM_KEY = ['codeReviews', 'getReviewStreamInfo', { reviewId: REVIEW_ID }];
const STREAM_PAYLOAD = {
  cloudAgentSessionId: 'cloud-session',
  organizationId: undefined,
  status: 'running',
  agentVersion: 'v2',
};
const DETAIL_DATA = {
  success: true,
  review: { id: REVIEW_ID },
  attempts: [],
  streamInfo: STREAM_PAYLOAD,
  tokenUsage: { input: 0, output: 0, cached: 0 },
};
const RESOLVED_AUTH = {
  user: { id: 'user-1' },
  authFailedResponse: null,
} as unknown as GetAuthResponse;

type MockQueryOptions = {
  queryKey: readonly unknown[];
  queryFn: (context: { signal: AbortSignal }) => Promise<unknown>;
};

const mockCreateTRPCContext =
  jest.fn<(opts?: { resolvedAuth?: GetAuthResponse }) => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockHeaders = jest.fn<() => Promise<Headers>>();
const mockDetailQueryFn = jest.fn<() => Promise<unknown>>();
const mockStreamInfoQueryFn = jest.fn<() => Promise<unknown>>();
const mockGetQueryOptions = jest.fn((input: { reviewId: string }): MockQueryOptions => ({
  queryKey: ['codeReviews', 'get', input],
  queryFn: () => mockDetailQueryFn(),
}));
const mockGetStreamInfoQueryOptions = jest.fn(
  (input: { reviewId: string; attemptId?: string }): MockQueryOptions => ({
    queryKey: ['codeReviews', 'getReviewStreamInfo', input],
    queryFn: () => mockStreamInfoQueryFn(),
  })
);
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  codeReviews: {
    get: { queryOptions: mockGetQueryOptions },
    getReviewStreamInfo: { queryOptions: mockGetStreamInfoQueryOptions },
  },
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));
jest.mock('next/headers', () => ({ headers: () => mockHeaders() }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: (args: unknown) => mockCreateTRPCOptionsProxy(args),
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: (opts?: { resolvedAuth?: GetAuthResponse }) => mockCreateTRPCContext(opts),
}));

describe('createReviewDetailQueryClient', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockHeaders.mockResolvedValue(new Headers());
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    mockDetailQueryFn.mockResolvedValue(DETAIL_DATA);
    mockStreamInfoQueryFn.mockResolvedValue({ success: true, ...STREAM_PAYLOAD });
  });

  it('reuses resolved auth and seeds stream metadata without a second stream query', async () => {
    const createReviewDetailQueryClient = await loadCreateReviewDetailQueryClient();
    const queryClient = await createReviewDetailQueryClient(REVIEW_ID, RESOLVED_AUTH);

    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: RESOLVED_AUTH });
    expect(mockDetailQueryFn).toHaveBeenCalledTimes(1);
    expect(mockStreamInfoQueryFn).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(DETAIL_KEY)).toEqual(DETAIL_DATA);
    expect(queryClient.getQueryData(STREAM_KEY)).toEqual({ success: true, ...STREAM_PAYLOAD });
  });

  it.each([
    {
      name: 'in-flight latest attempt',
      attempts: [
        { id: 'attempt-1', status: 'completed' },
        { id: 'attempt-2', status: 'running' },
      ],
      attemptId: 'attempt-2',
    },
    {
      name: 'completed fallback after a failed latest attempt',
      attempts: [
        { id: 'attempt-1', status: 'completed' },
        { id: 'attempt-2', status: 'failed' },
      ],
      attemptId: 'attempt-1',
    },
    {
      name: 'no attempts',
      attempts: [],
      attemptId: undefined,
    },
  ])(
    'hydrates stream metadata for the client default attempt ($name)',
    async ({ attempts, attemptId }) => {
      mockDetailQueryFn.mockResolvedValue({ ...DETAIL_DATA, attempts });
      const createReviewDetailQueryClient = await loadCreateReviewDetailQueryClient();

      const queryClient = await createReviewDetailQueryClient(REVIEW_ID, RESOLVED_AUTH);

      const input = attemptId ? { reviewId: REVIEW_ID, attemptId } : { reviewId: REVIEW_ID };
      const streamKey = ['codeReviews', 'getReviewStreamInfo', input];
      expect(mockGetStreamInfoQueryOptions).toHaveBeenCalledWith(input);
      expect(mockStreamInfoQueryFn).not.toHaveBeenCalled();
      expect(queryClient.getQueryData(streamKey)).toEqual({
        success: true,
        ...STREAM_PAYLOAD,
      });
    }
  );

  it('leaves stream metadata unhydrated when the detail response omits it', async () => {
    const detailWithoutStreamInfo = {
      success: true,
      review: DETAIL_DATA.review,
      attempts: DETAIL_DATA.attempts,
      tokenUsage: DETAIL_DATA.tokenUsage,
    };
    mockDetailQueryFn.mockResolvedValue(detailWithoutStreamInfo);
    const createReviewDetailQueryClient = await loadCreateReviewDetailQueryClient();

    const queryClient = await createReviewDetailQueryClient(REVIEW_ID, RESOLVED_AUTH);

    expect(mockGetStreamInfoQueryOptions).not.toHaveBeenCalled();
    expect(mockStreamInfoQueryFn).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(DETAIL_KEY)).toEqual(detailWithoutStreamInfo);
    expect(queryClient.getQueryData(STREAM_KEY)).toBeUndefined();
  });

  it('evicts a transient detail failure without querying stream metadata', async () => {
    mockDetailQueryFn.mockResolvedValue({ success: false, error: 'transient failure' });
    const createReviewDetailQueryClient = await loadCreateReviewDetailQueryClient();

    const queryClient = await createReviewDetailQueryClient(REVIEW_ID, RESOLVED_AUTH);

    expect(mockStreamInfoQueryFn).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(DETAIL_KEY)).toBeUndefined();
    expect(queryClient.getQueryData(STREAM_KEY)).toBeUndefined();
  });
});
