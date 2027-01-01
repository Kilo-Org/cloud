/* eslint-disable max-lines -- one file for the review-list pagination builder and the mutation wiring suites */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { reportAppError } from '@/lib/telemetry/app-error-reporting';
import { setTelemetrySink, type TelemetryEvent } from '@/lib/telemetry/error-sink';

import {
  buildReviewDetailQueryOptions,
  buildReviewFirstPageQueryOptions,
  buildReviewListQueryKey,
  buildReviewListQueryOptions,
  cancelReviewMutationFn,
  createManualReviewMutationFn,
  mergeReviewFirstPage,
  nextReviewPollFailureStreak,
  reconcileReviewListForMutation,
  retriggerReviewMutationFn,
  REVIEW_LIST_MAX_PAGES,
  REVIEW_PAGE_SIZE,
  REVIEW_POLL_MAX_CONSECUTIVE_FAILURES,
  type ReviewListCursor,
  selectReviewFirstPageAction,
  useCancelReview,
  useCreateManualReview,
  useRetriggerReview,
} from './use-code-reviews';
import { reconcileReviewListFirstPage } from './use-review-list-first-page-refresh';

type MutationOptions = {
  mutationFn?: (vars: unknown) => Promise<unknown>;
  onSuccess?: (data: unknown, vars: unknown) => void | Promise<void>;
  onError?: (error: unknown, vars?: { reviewId: string }) => void;
};

type QueryRefetchInterval = (query: { state: { data?: unknown } }) => number | false;

const cancelMutateMock = vi.fn();
const retriggerMutateMock = vi.fn();
const personalCreateMutateMock = vi.fn();
const orgCreateMutateMock = vi.fn();
const listForUserQueryMock = vi.fn();
const listForOrganizationQueryMock = vi.fn();
const invalidateQueriesMock = vi.fn();
const cancelQueriesMock = vi.fn();
const getQueryDataMock = vi.fn();
const setQueryDataMock = vi.fn();
const refetchQueriesMock = vi.fn();
const queryMock = vi.fn();
const findQueryMock = vi.fn();
const setOptionsMock = vi.fn();
const onlineManagerMock = vi.hoisted(() => ({ isOnline: vi.fn(() => true) }));
const toastErrorMock = vi.fn();

let lastCapturedOptions: MutationOptions | null = null;

vi.mock('@tanstack/react-query', () => ({
  onlineManager: onlineManagerMock,
  useMutation: (opts: MutationOptions) => {
    lastCapturedOptions = opts;
    return { mutate: vi.fn() };
  },
  useQuery: () => ({ data: undefined }),
  useInfiniteQuery: () => ({ data: undefined }),
  useQueryClient: () => ({
    cancelQueries: cancelQueriesMock,
    getQueryData: getQueryDataMock,
    setQueryData: setQueryDataMock,
    invalidateQueries: invalidateQueriesMock,
    refetchQueries: refetchQueriesMock,
    query: queryMock,
    getQueryCache: () => ({ find: findQueryMock }),
  }),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    codeReviews: {
      listForUser: { queryKey: () => ['codeReviews', 'listForUser'] },
      listForOrganization: {
        queryKey: (input: { organizationId: string }) => [
          'codeReviews',
          'listForOrganization',
          input,
        ],
      },
      get: {
        queryKey: (input: { reviewId: string }) => ['codeReviews', 'get', input],
        queryOptions: (input: { reviewId: string }) => ({
          queryKey: ['codeReviews', 'get', input],
        }),
      },
    },
  }),
  trpcClient: {
    codeReviews: {
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      listForUser: { query: (vars: unknown) => listForUserQueryMock(vars) },
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      listForOrganization: { query: (vars: unknown) => listForOrganizationQueryMock(vars) },
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      cancel: { mutate: (vars: unknown) => cancelMutateMock(vars) },
      // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
      retrigger: { mutate: (vars: unknown) => retriggerMutateMock(vars) },
    },
    personalReviewAgent: {
      createManualReviewJob: {
        // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
        mutate: (vars: unknown) => personalCreateMutateMock(vars),
      },
    },
    organizations: {
      reviewAgent: {
        createManualReviewJob: {
          // eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
          mutate: (vars: unknown) => orgCreateMutateMock(vars),
        },
      },
    },
  },
}));

vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  PERSONAL_SCOPE: 'personal',
}));

vi.mock('@kilocode/app-shared/code-review', () => ({
  hasInFlightReview: (reviews: { status: string }[]) =>
    reviews.some(review => review.status === 'running'),
  isInFlightReviewStatus: (status: string) => status === 'running',
}));

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { error: (msg: string) => toastErrorMock(msg) },
}));

const CREATE_VARS = {
  platform: 'github',
  url: 'https://github.com/foo/bar/pull/1',
  modelSlug: 'claude-opus-4-7',
} as const;

function getOptions(
  hook: 'cancel' | 'retrigger' | 'create',
  scope = 'personal',
  createOptions?: { silent?: boolean }
): MutationOptions {
  lastCapturedOptions = null;
  if (hook === 'cancel') {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    useCancelReview(scope);
  } else if (hook === 'retrigger') {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    useRetriggerReview(scope);
  } else {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    useCreateManualReview(scope, createOptions);
  }
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!lastCapturedOptions) {
    throw new Error(`mutation options for ${hook} were not captured`);
  }
  return lastCapturedOptions;
}

function getDetailRefetchInterval(): QueryRefetchInterval {
  const options = buildReviewDetailQueryOptions(createReviewTrpcStub(), 'review-1');
  return readDetailRefetchInterval(options);
}

beforeEach(() => {
  lastCapturedOptions = null;
  cancelMutateMock.mockReset();
  retriggerMutateMock.mockReset();
  personalCreateMutateMock.mockReset();
  orgCreateMutateMock.mockReset();
  listForUserQueryMock.mockReset();
  listForOrganizationQueryMock.mockReset();
  invalidateQueriesMock.mockReset();
  cancelQueriesMock.mockReset();
  getQueryDataMock.mockReset();
  setQueryDataMock.mockReset();
  refetchQueriesMock.mockReset();
  queryMock.mockReset();
  findQueryMock.mockReset();
  setOptionsMock.mockReset();
  onlineManagerMock.isOnline.mockReset();
  onlineManagerMock.isOnline.mockReturnValue(true);
  toastErrorMock.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('cancelReviewMutationFn', () => {
  it('throws a typed error carrying the server error message on {success:false}', async () => {
    cancelMutateMock.mockResolvedValue({
      success: false,
      error: 'Review cannot be cancelled in its current state.',
    });

    await expect(cancelReviewMutationFn({ reviewId: 'r1' })).rejects.toThrow(
      'Review cannot be cancelled in its current state.'
    );
  });

  it('resolves with the full success payload so the mutation lifecycle continues normally', async () => {
    const successPayload = { success: true, review: { id: 'r1', status: 'cancelled' } };
    cancelMutateMock.mockResolvedValueOnce(successPayload);

    await expect(cancelReviewMutationFn({ reviewId: 'r1' })).resolves.toEqual(successPayload);
  });
});

describe('useCancelReview wiring', () => {
  it('toasts the thrown error message via onError and does NOT invalidate queries', async () => {
    cancelMutateMock.mockResolvedValue({
      success: false,
      error: 'Already completed',
    });
    const opts = getOptions('cancel');

    let thrown: unknown = null;
    try {
      await opts.mutationFn?.({ reviewId: 'r1' });
    } catch (error) {
      thrown = error;
      opts.onError?.(error);
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe('Already completed');
    expect(toastErrorMock).toHaveBeenCalledWith('Already completed');
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
  });

  it('reconciles page one and exactly invalidates the detail key on real success', async () => {
    const opts = getOptions('cancel');
    void opts.onSuccess?.({ success: true, review: { id: 'r1' } }, { reviewId: 'r1' });

    await vi.waitFor(() => {
      expect(invalidateQueriesMock).toHaveBeenCalledWith({
        queryKey: ['codeReviews', 'get', { reviewId: 'r1' }],
        exact: true,
      });
    });
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1);
    expect(invalidateQueriesMock).not.toHaveBeenCalledWith({
      queryKey: buildReviewListQueryKey(createReviewTrpcStub(), 'personal'),
    });
    expect(refetchQueriesMock).toHaveBeenCalledWith({
      queryKey: buildReviewListQueryKey(createReviewTrpcStub(), 'personal'),
      exact: true,
    });
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it('keeps the organization list scope on exact page-one reconciliation', async () => {
    const opts = getOptions('cancel', 'org_42');
    void opts.onSuccess?.({ success: true, review: { id: 'r1' } }, { reviewId: 'r1' });

    await vi.waitFor(() => {
      expect(invalidateQueriesMock).toHaveBeenCalledWith({
        queryKey: ['codeReviews', 'get', { reviewId: 'r1' }],
        exact: true,
      });
    });
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1);
    expect(refetchQueriesMock).toHaveBeenCalledWith({
      queryKey: ['codeReviews', 'listForOrganization', { organizationId: 'org_42' }],
      exact: true,
    });
  });
});

describe('retriggerReviewMutationFn', () => {
  it('rejects with the localized copy when the retry did not start', async () => {
    retriggerMutateMock.mockResolvedValueOnce({
      success: false,
      error: 'Dispatch failed: could not reach the code review service.',
    });

    await expect(retriggerReviewMutationFn({ reviewId: 'r2' })).rejects.toThrow(
      i18n.t('codeReviewer.reviewDetail.retryNotStarted')
    );
  });

  it('resolves with the full success payload on success', async () => {
    const successPayload = { success: true, review: { id: 'r2', status: 'queued' } };
    retriggerMutateMock.mockResolvedValueOnce(successPayload);

    await expect(retriggerReviewMutationFn({ reviewId: 'r2' })).resolves.toEqual(successPayload);
  });
});

describe('useRetriggerReview wiring', () => {
  it('toasts the localized copy via onError and refreshes the review', async () => {
    retriggerMutateMock.mockResolvedValueOnce({
      success: false,
      error: 'Provider rate limit hit',
    });
    const opts = getOptions('retrigger');

    try {
      await opts.mutationFn?.({ reviewId: 'r2' });
    } catch (error) {
      opts.onError?.(error, { reviewId: 'r2' });
    }

    expect(toastErrorMock).toHaveBeenCalledWith(
      i18n.t('codeReviewer.reviewDetail.retryNotStarted')
    );
    await vi.waitFor(() => {
      expect(invalidateQueriesMock).toHaveBeenCalledWith({
        queryKey: ['codeReviews', 'get', { reviewId: 'r2' }],
        exact: true,
      });
    });
    expect(invalidateQueriesMock).not.toHaveBeenCalledWith({
      queryKey: buildReviewListQueryKey(createReviewTrpcStub(), 'personal'),
    });
  });

  it('reconciles page one and exactly invalidates the detail key on real success', async () => {
    const opts = getOptions('retrigger');
    void opts.onSuccess?.({ success: true }, { reviewId: 'r2' });

    await vi.waitFor(() => {
      expect(invalidateQueriesMock).toHaveBeenCalledWith({
        queryKey: ['codeReviews', 'get', { reviewId: 'r2' }],
        exact: true,
      });
    });
    expect(invalidateQueriesMock).toHaveBeenCalledTimes(1);
    expect(invalidateQueriesMock).not.toHaveBeenCalledWith({
      queryKey: buildReviewListQueryKey(createReviewTrpcStub(), 'personal'),
    });
    expect(toastErrorMock).not.toHaveBeenCalled();
  });
});

describe('createManualReviewMutationFn', () => {
  it('propagates a server rejection message (personal scope)', async () => {
    personalCreateMutateMock.mockRejectedValue(new Error('Invalid pull request URL'));

    await expect(createManualReviewMutationFn('personal', CREATE_VARS)).rejects.toThrow(
      'Invalid pull request URL'
    );
  });

  it('propagates a server rejection message (org scope)', async () => {
    orgCreateMutateMock.mockRejectedValue(new Error('Provider not connected for organization'));

    await expect(createManualReviewMutationFn('org_42', CREATE_VARS)).rejects.toThrow(
      'Provider not connected for organization'
    );
    expect(orgCreateMutateMock).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org_42' })
    );
  });

  it('resolves with the full success payload (including reviewId) so caller navigation works', async () => {
    const successPayload = { reviewId: 'rev_abc123', outputMode: 'provider' };
    personalCreateMutateMock.mockResolvedValue(successPayload);

    await expect(createManualReviewMutationFn('personal', CREATE_VARS)).resolves.toEqual(
      successPayload
    );
  });
});

describe('code-review refusal reporting', () => {
  let events: TelemetryEvent[] = [];

  beforeEach(() => {
    events = [];
    setTelemetrySink(event => {
      events.push(event);
    });
  });

  afterEach(() => {
    setTelemetrySink(null);
  });

  async function captureRejection(run: () => Promise<unknown>): Promise<unknown> {
    try {
      await run();
    } catch (error) {
      return error;
    }
    throw new Error('expected the mutation to reject');
  }

  it('files one warning event for a refused cancel, preserving the Error and message', async () => {
    cancelMutateMock.mockResolvedValueOnce({ success: false, error: 'Already completed' });
    const error = await captureRejection(() => cancelReviewMutationFn({ reviewId: 'r1' }));

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('Already completed');
    reportAppError(error, { source: 'mutation' });

    expect(events).toHaveLength(1);
    expect(events[0]?.level).toBe('warning');
    expect(events[0]?.fingerprint).toEqual(['code-reviews-refusal', 'cancel']);
    expect(events[0]?.tags).toEqual({
      'error.subsystem': 'code-reviews',
      'error.source': 'mutation',
      'error.operation': 'cancel',
    });
  });

  it('files one warning event for a refused retrigger, preserving the Error and message', async () => {
    retriggerMutateMock.mockResolvedValueOnce({ success: false, error: 'Dispatch failed' });
    const error = await captureRejection(() => retriggerReviewMutationFn({ reviewId: 'r2' }));

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(i18n.t('codeReviewer.reviewDetail.retryNotStarted'));
    reportAppError(error, { source: 'mutation' });

    expect(events).toHaveLength(1);
    expect(events[0]?.level).toBe('warning');
    expect(events[0]?.fingerprint).toEqual(['code-reviews-refusal', 'retrigger']);
  });

  it('still reports a plain mutation error as an event', () => {
    reportAppError(new Error('boom'), { source: 'mutation' });
    expect(events).toHaveLength(1);
  });
});

describe('useCreateManualReview wiring', () => {
  it('toasts the thrown error message via onError and does NOT invalidate queries', async () => {
    const opts = getOptions('create', 'personal');
    personalCreateMutateMock.mockRejectedValue(new Error('Insufficient balance'));

    let thrown: unknown = null;
    try {
      await opts.mutationFn?.(CREATE_VARS);
    } catch (error) {
      thrown = error;
      opts.onError?.(error);
    }

    expect((thrown as Error).message).toBe('Insufficient balance');
    expect(toastErrorMock).toHaveBeenCalledWith('Insufficient balance');
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
  });

  it('reconciles page one without prefix-invalidating the list', async () => {
    const opts = getOptions('create', 'personal');
    void opts.onSuccess?.({ reviewId: 'rev_abc123', outputMode: 'provider' }, undefined);

    await vi.waitFor(() => {
      expect(refetchQueriesMock).toHaveBeenCalledWith({
        queryKey: buildReviewListQueryKey(createReviewTrpcStub(), 'personal'),
        exact: true,
      });
    });
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it('stays silent in silent mode so a screen that renders the failure inline owns the channel', async () => {
    const opts = getOptions('create', 'personal', { silent: true });
    personalCreateMutateMock.mockRejectedValue(new Error('Insufficient balance'));

    await opts.mutationFn?.(CREATE_VARS).catch((error: unknown) => {
      opts.onError?.(error);
    });

    expect(toastErrorMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// buildReviewListQueryOptions: keyset pagination behind useReviewList
// ---------------------------------------------------------------------------

type ReviewPage = {
  success: boolean;
  reviews: { id: string; status: string }[];
  total?: number | null;
  hasMore?: boolean;
  nextCursor?: ReviewListCursor | null;
  error?: string;
};

type ReviewListOptions = ReturnType<typeof buildReviewListQueryOptions>;

function createReviewTrpcStub() {
  const stub = {
    codeReviews: {
      listForUser: { queryKey: () => ['codeReviews', 'listForUser'] },
      listForOrganization: {
        queryKey: (input: { organizationId: string }) => [
          'codeReviews',
          'listForOrganization',
          input,
        ],
      },
      get: {
        queryKey: (input: { reviewId: string }) => ['codeReviews', 'get', input],
        queryOptions: (input: { reviewId: string }) => ({
          queryKey: ['codeReviews', 'get', input],
        }),
      },
    },
  };
  return stub as never;
}

function reviewCursorFor(id: string): ReviewListCursor {
  return { createdAt: '2026-01-01T00:00:00.123456Z', id };
}

function makePage(count: number, hasMore = false, status = 'completed'): ReviewPage {
  const reviews = Array.from({ length: count }, (_, index) => ({
    id: `review-${index}`,
    status,
  }));
  const lastReview = reviews.at(-1);
  return {
    success: true,
    reviews,
    total: null,
    hasMore,
    nextCursor: hasMore && lastReview ? reviewCursorFor(lastReview.id) : null,
  };
}

function makePageWithIds(ids: string[], hasMore = false): ReviewPage {
  const lastId = ids.at(-1);
  return {
    success: true,
    reviews: ids.map(id => ({ id, status: 'running' })),
    total: null,
    hasMore,
    nextCursor: hasMore && lastId ? reviewCursorFor(lastId) : null,
  };
}

// eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
function callQueryFn(
  options: ReviewListOptions,
  pageParam: ReviewListCursor | null
): Promise<ReviewPage> {
  const queryFn = options.queryFn as unknown as (context: {
    pageParam: ReviewListCursor | null;
  }) => Promise<ReviewPage>;
  return queryFn({ pageParam });
}

function readGetNextPageParam(
  options: ReviewListOptions
): (lastPage: ReviewPage, pages: ReviewPage[]) => ReviewListCursor | undefined {
  return options.getNextPageParam as unknown as (
    lastPage: ReviewPage,
    pages: ReviewPage[]
  ) => ReviewListCursor | undefined;
}

type ReviewProbeOptions = ReturnType<typeof buildReviewFirstPageQueryOptions>;

function readProbeRefetchInterval(
  options: ReviewProbeOptions
): (query: { state: { data?: ReviewPage } }) => number | false {
  return options.refetchInterval as unknown as (query: {
    state: { data?: ReviewPage };
  }) => number | false;
}

describe('buildReviewListQueryOptions (keyset cursor pagination)', () => {
  it('uses the listForUser key, starts at a null cursor, and requests the first page without a total', async () => {
    const options = buildReviewListQueryOptions(createReviewTrpcStub(), 'personal');
    listForUserQueryMock.mockResolvedValueOnce(makePage(1));

    expect(options.queryKey).toEqual(['codeReviews', 'listForUser']);
    expect(options.initialPageParam).toBeNull();
    expect(REVIEW_PAGE_SIZE).toBe(50);

    await callQueryFn(options, null);

    expect(listForUserQueryMock).toHaveBeenCalledWith({
      limit: 50,
      includeTotal: false,
    });
  });

  it('uses the listForOrganization key and passes the cursor through without a total', async () => {
    const options = buildReviewListQueryOptions(createReviewTrpcStub(), 'org_42');
    const cursor = { createdAt: '2026-01-01 00:00:00.123456+00', id: 'review-49' };
    listForOrganizationQueryMock.mockResolvedValueOnce(makePage(50));

    expect(options.queryKey).toEqual([
      'codeReviews',
      'listForOrganization',
      { organizationId: 'org_42' },
    ]);

    await callQueryFn(options, cursor);

    expect(listForOrganizationQueryMock).toHaveBeenCalledWith({
      organizationId: 'org_42',
      limit: 50,
      includeTotal: false,
      cursor,
    });
  });

  it('advances with the next cursor while hasMore is true', () => {
    const options = buildReviewListQueryOptions(createReviewTrpcStub(), 'personal');
    const getNextPageParam = readGetNextPageParam(options);
    const page = makePage(50, true);

    expect(getNextPageParam(page, [page])).toEqual(reviewCursorFor('review-49'));
    expect(getNextPageParam({ ...page, nextCursor: null }, [page])).toBeUndefined();
  });

  it('stops forward paging at the retention bound instead of evicting the newest page', () => {
    const options = buildReviewListQueryOptions(createReviewTrpcStub(), 'personal');
    const getNextPageParam = readGetNextPageParam(options);
    const page = makePage(50, true);
    const atBound = Array.from({ length: REVIEW_LIST_MAX_PAGES }, () => page);
    const belowBound = atBound.slice(0, REVIEW_LIST_MAX_PAGES - 1);

    // The list is newest-first, so React Query's `maxPages` trim would drop the
    // front (newest) page. Refusing the next page keeps the newest page retained
    // and makes `mergeReviewFirstPage`'s page-one guard reachable forever.
    expect(getNextPageParam(page, atBound)).toBeUndefined();
    expect(getNextPageParam(page, belowBound)).toEqual(reviewCursorFor('review-49'));
  });

  it('stops pagination when hasMore is false or the page failed', () => {
    const options = buildReviewListQueryOptions(createReviewTrpcStub(), 'personal');
    const getNextPageParam = readGetNextPageParam(options);

    expect(getNextPageParam(makePage(50, false), [])).toBeUndefined();
    expect(getNextPageParam({ success: false, reviews: [], error: 'boom' }, [])).toBeUndefined();
  });

  it('rejects a resolved failure page instead of treating it as an ordinary page', async () => {
    const options = buildReviewListQueryOptions(createReviewTrpcStub(), 'personal');
    listForUserQueryMock.mockResolvedValueOnce({ success: false, reviews: [], error: 'boom' });

    await expect(callQueryFn(options, null)).rejects.toThrow('boom');
  });

  it('rejects a resolved failure next page and retries the same cursor', async () => {
    const options = buildReviewListQueryOptions(createReviewTrpcStub(), 'personal');
    const getNextPageParam = readGetNextPageParam(options);

    const page1 = makePage(50, true);
    const cursor = getNextPageParam(page1, [page1]);
    expect(cursor).toEqual(reviewCursorFor('review-49'));
    if (!cursor) {
      throw new Error('expected a next cursor');
    }

    listForUserQueryMock.mockResolvedValueOnce(page1);
    const loaded = await callQueryFn(options, null);
    expect(loaded.reviews).toHaveLength(50);

    // A resolved `{ success: false }` payload must reject like a thrown error
    // so `isFetchNextPageError` fires; the already-loaded rows stay held.
    listForUserQueryMock.mockResolvedValueOnce({ success: false, reviews: [], error: 'boom' });
    await expect(callQueryFn(options, cursor)).rejects.toThrow('boom');
    expect(loaded.reviews).toHaveLength(50);
    expect(getNextPageParam(page1, [page1])).toEqual(cursor);

    // No page was appended, so retrying asks for the same cursor again.
    const page2 = makePage(10, false);
    listForUserQueryMock.mockResolvedValueOnce(page2);
    await expect(callQueryFn(options, cursor)).resolves.toEqual(page2);
    expect(listForUserQueryMock).toHaveBeenLastCalledWith({
      limit: 50,
      includeTotal: false,
      cursor,
    });
  });

  it('keeps the loaded rows and retries the same cursor after a failed next page', async () => {
    const options = buildReviewListQueryOptions(createReviewTrpcStub(), 'personal');
    const getNextPageParam = readGetNextPageParam(options);

    const page1 = makePage(50, true);
    const cursor = getNextPageParam(page1, [page1]);
    if (!cursor) {
      throw new Error('expected a next cursor');
    }

    listForUserQueryMock.mockResolvedValueOnce(page1);
    const loaded = await callQueryFn(options, null);

    expect(loaded.reviews).toHaveLength(50);
    expect(getNextPageParam(page1, [page1])).toEqual(cursor);

    // The next page fails: the rows already loaded stay held and the retry
    // policy asks for the same cursor again instead of dropping or skipping.
    listForUserQueryMock.mockRejectedValueOnce(new Error('network down'));
    await expect(callQueryFn(options, cursor)).rejects.toThrow('network down');
    expect(loaded.reviews).toHaveLength(50);
    expect(getNextPageParam(page1, [page1])).toEqual(cursor);

    // Retrying the same cursor resolves, and the terminal page stops paging.
    const page2 = makePage(10, false);
    listForUserQueryMock.mockResolvedValueOnce(page2);
    await callQueryFn(options, cursor);

    expect(listForUserQueryMock).toHaveBeenLastCalledWith({
      limit: 50,
      includeTotal: false,
      cursor,
    });
    expect(getNextPageParam(page2, [page1, page2])).toBeUndefined();
  });

  it('bounds retention with maxPages and keeps the poll off the infinite query', () => {
    const options = buildReviewListQueryOptions(createReviewTrpcStub(), 'personal');

    expect(options.maxPages).toBe(REVIEW_LIST_MAX_PAGES);
    expect(options.maxPages).toBeGreaterThan(0);
    expect(options).not.toHaveProperty('refetchInterval');
  });
});

// ---------------------------------------------------------------------------
// buildReviewFirstPageQueryOptions: the off-the-infinite-query page-one poll
// ---------------------------------------------------------------------------

type ReviewListCacheParam = Parameters<typeof mergeReviewFirstPage>[0];
type ReviewListPageParam = Parameters<typeof mergeReviewFirstPage>[1];

function asListCache(
  pages: ReviewPage[],
  pageParams: unknown[]
): NonNullable<ReviewListCacheParam> {
  return { pages, pageParams } as unknown as NonNullable<ReviewListCacheParam>;
}

function asReviewPage(page: ReviewPage): NonNullable<ReviewListPageParam> {
  return page as unknown as NonNullable<ReviewListPageParam>;
}

describe('buildReviewFirstPageQueryOptions (page-one probe)', () => {
  it('keys the probe under the list key so prefix invalidation still matches', () => {
    const trpc = createReviewTrpcStub();
    const listKey = buildReviewListQueryKey(trpc, 'personal');
    const options = buildReviewFirstPageQueryOptions(trpc, 'personal', { enabled: true });

    expect(listKey).toEqual(['codeReviews', 'listForUser']);
    expect(options.queryKey.slice(0, listKey.length)).toEqual(listKey);
    expect(options.queryKey.length).toBeGreaterThan(listKey.length);
  });

  it('keys the org probe under the org list key', () => {
    const trpc = createReviewTrpcStub();
    const listKey = buildReviewListQueryKey(trpc, 'org_42');
    const options = buildReviewFirstPageQueryOptions(trpc, 'org_42', { enabled: true });

    expect(listKey).toEqual(['codeReviews', 'listForOrganization', { organizationId: 'org_42' }]);
    expect(options.queryKey.slice(0, listKey.length)).toEqual(listKey);
    expect(options.queryKey.length).toBeGreaterThan(listKey.length);
  });

  it('fetches page one without a total, with the caller enabled flag and a zero staleTime', async () => {
    const trpc = createReviewTrpcStub();
    const options = buildReviewFirstPageQueryOptions(trpc, 'personal', { enabled: true });

    expect(options.staleTime).toBe(0);
    expect(options.enabled).toBe(true);
    expect(buildReviewFirstPageQueryOptions(trpc, 'personal', { enabled: false }).enabled).toBe(
      false
    );

    listForUserQueryMock.mockResolvedValueOnce(makePage(1));
    await options.queryFn();

    expect(listForUserQueryMock).toHaveBeenCalledTimes(1);
    expect(listForUserQueryMock).toHaveBeenCalledWith({
      limit: 50,
      includeTotal: false,
    });
  });

  it('polls page one every 5s only while that page holds a running review', () => {
    const options = buildReviewFirstPageQueryOptions(createReviewTrpcStub(), 'personal', {
      enabled: true,
    });
    const refetchInterval = readProbeRefetchInterval(options);

    expect(refetchInterval({ state: { data: makePage(50, true, 'running') } })).toBe(5000);
    // A settled page with no running review is the one state that stops it.
    expect(refetchInterval({ state: { data: makePage(50, false) } })).toBe(false);
  });

  it('keeps polling through a transient failure instead of clearing the interval', () => {
    const options = buildReviewFirstPageQueryOptions(createReviewTrpcStub(), 'personal', {
      enabled: true,
    });
    const refetchInterval = readProbeRefetchInterval(options);

    // No page delivered yet (the first probe fetch failed): the review may still
    // be running, so the interval must not clear on that one blip.
    expect(refetchInterval({ state: {} })).toBe(5000);
    // The last successful page is still held after a failed refetch (React Query
    // keeps `data` on error), and a defensive failure payload keeps it polling.
    expect(
      refetchInterval({ state: { data: { success: false, reviews: [], error: 'boom' } } })
    ).toBe(5000);
    expect(refetchInterval({ state: { data: makePage(50, true, 'running') } })).toBe(5000);
  });

  it('stops polling once the consecutive-failure bound is reached', () => {
    const withoutPage = { state: {} };
    const withRunningReview = { state: { data: makePage(50, true, 'running') } };
    const belowBound = buildReviewFirstPageQueryOptions(createReviewTrpcStub(), 'personal', {
      enabled: true,
      failedPolls: REVIEW_POLL_MAX_CONSECUTIVE_FAILURES - 1,
    });
    const atBound = buildReviewFirstPageQueryOptions(createReviewTrpcStub(), 'personal', {
      enabled: true,
      failedPolls: REVIEW_POLL_MAX_CONSECUTIVE_FAILURES,
    });

    // Below the bound a running review keeps re-arming, with or without a page.
    expect(readProbeRefetchInterval(belowBound)(withoutPage)).toBe(5000);
    expect(readProbeRefetchInterval(belowBound)(withRunningReview)).toBe(5000);
    // At the bound every poll has failed: stop the loop until a refresh restarts it.
    expect(readProbeRefetchInterval(atBound)(withoutPage)).toBe(false);
    expect(readProbeRefetchInterval(atBound)(withRunningReview)).toBe(false);
  });

  it('counts consecutive failed polls and clears them on a delivered page', () => {
    // No failure has settled yet: the streak stays empty.
    expect(nextReviewPollFailureStreak(0, { dataUpdatedAt: 0, errorUpdatedAt: 0 })).toBe(0);
    // A delivered page is the newer settle: the streak restarts even though the
    // probe still holds the page it delivered before.
    expect(nextReviewPollFailureStreak(2, { dataUpdatedAt: 200, errorUpdatedAt: 100 })).toBe(0);
    // A failed poll is the newer settle: advance. This is the retained-page case
    // — `dataUpdatedAt` stays put on a failed refetch.
    expect(nextReviewPollFailureStreak(0, { dataUpdatedAt: 100, errorUpdatedAt: 200 })).toBe(1);
    expect(nextReviewPollFailureStreak(1, { dataUpdatedAt: 100, errorUpdatedAt: 300 })).toBe(2);
  });

  it('rejects a resolved failure page like the list builder so a handler error never becomes probe data', async () => {
    const options = buildReviewFirstPageQueryOptions(createReviewTrpcStub(), 'personal', {
      enabled: true,
    });
    listForUserQueryMock.mockResolvedValueOnce({ success: false, reviews: [], error: 'boom' });

    await expect(options.queryFn()).rejects.toThrow('boom');
  });
});

type ReviewDetailOptions = ReturnType<typeof buildReviewDetailQueryOptions>;

function readDetailRefetchInterval(
  options: ReviewDetailOptions
): (query: { state: { data?: unknown } }) => number | false {
  return options.refetchInterval as unknown as (query: {
    state: { data?: unknown };
  }) => number | false;
}

describe('useReviewDetail polling', () => {
  it('polls a running review at the shared cadence and stops once it settles', () => {
    const detailInterval = getDetailRefetchInterval();
    const probeInterval = readProbeRefetchInterval(
      buildReviewFirstPageQueryOptions(createReviewTrpcStub(), 'personal', { enabled: true })
    );
    const running = { state: { data: { success: true, review: { status: 'running' } } } };
    const completed = { state: { data: { success: true, review: { status: 'completed' } } } };

    // One cadence: the detail screen and the page-one probe poll a running review
    // at the same rate, so changing one cannot leave the other behind.
    expect(detailInterval(running)).toBe(
      probeInterval({ state: { data: makePage(50, true, 'running') } })
    );
    expect(detailInterval(running)).toBe(5000);
    // A settled review stops it; a held failure payload and a missing payload
    // have no review to poll.
    expect(detailInterval(completed)).toBe(false);
    expect(detailInterval({ state: { data: { success: false, error: 'boom' } } })).toBe(false);
    expect(detailInterval({ state: {} })).toBe(false);
  });

  it('stops polling once the consecutive-failure bound is reached even with cached in-flight data', () => {
    const running = { state: { data: { success: true, review: { status: 'running' } } } };
    const belowBound = buildReviewDetailQueryOptions(createReviewTrpcStub(), 'review-1', {
      failedPolls: REVIEW_POLL_MAX_CONSECUTIVE_FAILURES - 1,
    });
    const atBound = buildReviewDetailQueryOptions(createReviewTrpcStub(), 'review-1', {
      failedPolls: REVIEW_POLL_MAX_CONSECUTIVE_FAILURES,
    });

    expect(readDetailRefetchInterval(belowBound)(running)).toBe(5000);
    expect(readDetailRefetchInterval(atBound)(running)).toBe(false);
  });
});

describe('mergeReviewFirstPage', () => {
  it('replaces page one and leaves pageParams and later pages untouched', () => {
    const oldFirst = makePage(2, true);
    const oldSecond = makePage(2, false);
    const fresh = makePage(3, true);
    const existing = asListCache([oldFirst, oldSecond], [0, 2]);

    const merged = mergeReviewFirstPage(existing, asReviewPage(fresh));

    expect(merged?.pages).toEqual([fresh, oldSecond]);
    expect(merged?.pageParams).toEqual([0, 2]);
  });

  it('returns the existing cache unchanged when it has no pages', () => {
    const existing = asListCache([], []);

    expect(mergeReviewFirstPage(existing, asReviewPage(makePage(1)))).toBe(existing);
  });

  it('leaves the list untouched when the cache does not start at offset 0', () => {
    // `buildReviewListQueryOptions` caps forward paging so page one is never
    // evicted from the front; the guard is the defensive no-op for any cache
    // whose head is not offset 0.
    const retainedFirst = makePage(2, true, 'running');
    const retainedSecond = makePage(2, false);
    const existing = asListCache([retainedFirst, retainedSecond], [50, 100]);

    expect(mergeReviewFirstPage(existing, asReviewPage(makePage(3, true)))).toBe(existing);
  });

  it('leaves the list untouched when the probe page is not successful', () => {
    const existing = asListCache([makePage(1)], [0]);

    expect(
      mergeReviewFirstPage(existing, asReviewPage({ success: false, reviews: [], error: 'boom' }))
    ).toBe(existing);
  });

  it('no-ops on a missing cache', () => {
    expect(mergeReviewFirstPage(undefined, asReviewPage(makePage(1)))).toBeUndefined();
    expect(mergeReviewFirstPage(undefined, undefined)).toBeUndefined();
  });
});

describe('selectReviewFirstPageAction', () => {
  it('merges when the fresh page one holds the same rows in the same order', () => {
    const existing = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c'])],
      [0, 2]
    );

    expect(
      selectReviewFirstPageAction(existing, asReviewPage(makePageWithIds(['a', 'b'], true)))
    ).toBe('merge');
  });

  it('refetches the retained pages when a review added at the top shifts the boundary', () => {
    // `created_at desc`: page one is [a, b] and page two starts at offset 2. A
    // new review at the top makes page one [new, a], so the retained page two
    // (offset 2) now starts at the row that was page one's last entry — merging
    // would skip the row that moved across the boundary.
    const existing = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c'])],
      [0, 2]
    );

    expect(
      selectReviewFirstPageAction(existing, asReviewPage(makePageWithIds(['new', 'a'], true)))
    ).toBe('refetch');
  });

  it('merges when only one page is retained, whatever the probe holds', () => {
    // No later page to desync: the next page param is recomputed from the new
    // page one.
    const existing = asListCache([makePageWithIds(['a', 'b'], true)], [0]);

    expect(
      selectReviewFirstPageAction(existing, asReviewPage(makePageWithIds(['new', 'a'], true)))
    ).toBe('merge');
  });

  it('merges (no-op) when there is no cache or the probe failed', () => {
    expect(selectReviewFirstPageAction(undefined, asReviewPage(makePage(1)))).toBe('merge');
    expect(
      selectReviewFirstPageAction(
        asListCache([makePage(1), makePage(1)], [0, 1]),
        asReviewPage({ success: false, reviews: [], error: 'boom' })
      )
    ).toBe('merge');
  });
});

describe('reconcileReviewListFirstPage', () => {
  const LIST_KEY = ['codeReviews', 'listForUser'];
  const fakeQuery = {
    options: { queryKey: LIST_KEY, marker: 'previous-options' },
    state: { fetchStatus: 'idle' },
    setOptions: setOptionsMock,
  };

  function queryClientStub(): Parameters<typeof reconcileReviewListFirstPage>[0] {
    findQueryMock.mockReturnValue(fakeQuery);
    queryMock.mockImplementation(({ queryFn }: { queryFn: () => Promise<unknown> }) => queryFn());
    return {
      getQueryData: getQueryDataMock,
      setQueryData: setQueryDataMock,
      refetchQueries: refetchQueriesMock,
      cancelQueries: cancelQueriesMock,
      query: queryMock,
      getQueryCache: () => ({ find: findQueryMock }),
    } as unknown as Parameters<typeof reconcileReviewListFirstPage>[0];
  }

  it('fetches only page one and merges it when the boundary is unchanged', async () => {
    const first = makePageWithIds(['a', 'b'], true);
    const second = makePageWithIds(['c']);
    const existing = asListCache([first, second], [0, 2]);
    const fresh = asReviewPage({ ...makePageWithIds(['a', 'b'], true), total: 99 });
    getQueryDataMock.mockReturnValue(existing);
    listForUserQueryMock.mockResolvedValueOnce(fresh);
    const captured: { updated: ReviewListCacheParam } = { updated: undefined };
    setQueryDataMock.mockImplementation(
      (_key: unknown, updater: (cache: ReviewListCacheParam) => ReviewListCacheParam) => {
        captured.updated = updater(existing);
      }
    );

    await reconcileReviewListFirstPage(queryClientStub(), LIST_KEY, 'personal');

    expect(listForUserQueryMock).toHaveBeenCalledTimes(1);
    expect(listForUserQueryMock).toHaveBeenCalledWith({
      limit: REVIEW_PAGE_SIZE,
      includeTotal: false,
    });
    expect(refetchQueriesMock).not.toHaveBeenCalled();
    expect(captured.updated?.pages[0]).toBe(fresh);
    expect(captured.updated?.pages).toEqual([fresh, second]);
    expect(captured.updated?.pageParams).toEqual([0, 2]);
  });

  it('merges page one when the mutated review is on page one', async () => {
    const existing = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c'])],
      [null, { createdAt: '2026-01-01T00:00:00.123456Z', id: 'b' }]
    );
    const fresh = asReviewPage(makePageWithIds(['a', 'b'], true));
    getQueryDataMock.mockReturnValue(existing);
    listForUserQueryMock.mockResolvedValueOnce(fresh);

    await reconcileReviewListForMutation(queryClientStub(), LIST_KEY, {
      scope: 'personal',
      reviewId: 'a',
    });

    expect(refetchQueriesMock).not.toHaveBeenCalled();
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
  });

  it('refetches retained pages when the mutated review lives beyond page one', async () => {
    // A mutation initiated from the detail screen changes a row on page two
    // without changing page one's boundary; a page-one-only merge would leave
    // that cached row stale indefinitely.
    const existing = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c', 'd'])],
      [null, { createdAt: '2026-01-01T00:00:00.123456Z', id: 'b' }]
    );
    const fresh = asReviewPage(makePageWithIds(['a', 'b'], true));
    getQueryDataMock.mockReturnValue(existing);
    listForUserQueryMock.mockResolvedValueOnce(fresh);

    await reconcileReviewListForMutation(queryClientStub(), LIST_KEY, {
      scope: 'personal',
      reviewId: 'c',
    });

    expect(refetchQueriesMock).toHaveBeenCalledWith({ queryKey: LIST_KEY, exact: true });
    expect(setQueryDataMock).not.toHaveBeenCalled();
  });

  it('carries a mutation refresh through a superseding focus reconciliation', async () => {
    const existing = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c', 'd'])],
      [null, { createdAt: '2026-01-01T00:00:00.123456Z', id: 'b' }]
    );
    const fresh = makePageWithIds(['a', 'b'], true);
    const mutationPage = Promise.withResolvers<ReviewPage>();
    const focusPage = Promise.withResolvers<ReviewPage>();
    getQueryDataMock.mockReturnValue(existing);
    listForUserQueryMock
      .mockImplementationOnce(() => mutationPage.promise)
      .mockImplementationOnce(() => focusPage.promise);
    const queryClient = queryClientStub();

    const mutation = reconcileReviewListForMutation(queryClient, LIST_KEY, {
      scope: 'personal',
      reviewId: 'c',
    });
    const focus = reconcileReviewListFirstPage(queryClient, LIST_KEY, 'personal');
    focusPage.resolve(fresh);
    await focus;

    expect(refetchQueriesMock).toHaveBeenCalledWith({ queryKey: LIST_KEY, exact: true });
    expect(setQueryDataMock).not.toHaveBeenCalled();

    mutationPage.resolve(fresh);
    await mutation;
    expect(setQueryDataMock).not.toHaveBeenCalled();
  });

  it('keeps the mutation refresh pending when the mutation settles before the superseding focus', async () => {
    const existing = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c', 'd'])],
      [null, { createdAt: '2026-01-01T00:00:00.123456Z', id: 'b' }]
    );
    const fresh = makePageWithIds(['a', 'b'], true);
    const mutationPage = Promise.withResolvers<ReviewPage>();
    const focusPage = Promise.withResolvers<ReviewPage>();
    getQueryDataMock.mockReturnValue(existing);
    listForUserQueryMock
      .mockImplementationOnce(() => mutationPage.promise)
      .mockImplementationOnce(() => focusPage.promise);
    const queryClient = queryClientStub();

    const mutation = reconcileReviewListForMutation(queryClient, LIST_KEY, {
      scope: 'personal',
      reviewId: 'c',
    });
    const focus = reconcileReviewListFirstPage(queryClient, LIST_KEY, 'personal');
    mutationPage.resolve(fresh);
    await mutation;
    expect(refetchQueriesMock).not.toHaveBeenCalled();

    focusPage.resolve(fresh);
    await focus;

    expect(refetchQueriesMock).toHaveBeenCalledWith({ queryKey: LIST_KEY, exact: true });
    expect(setQueryDataMock).not.toHaveBeenCalled();
  });

  it('refetches retained pages when a probe write lands during a mutation reconcile', async () => {
    const existing = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c', 'd'])],
      [null, { createdAt: '2026-01-01T00:00:00.123456Z', id: 'b' }]
    );
    const probeMerged = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c', 'd'])],
      [null, { createdAt: '2026-01-01T00:00:00.123456Z', id: 'b' }]
    );
    const mutationPage = Promise.withResolvers<ReviewPage>();
    getQueryDataMock.mockReturnValueOnce(existing).mockReturnValue(probeMerged);
    listForUserQueryMock.mockImplementationOnce(() => mutationPage.promise);

    const mutation = reconcileReviewListForMutation(queryClientStub(), LIST_KEY, {
      scope: 'personal',
      reviewId: 'c',
    });
    mutationPage.resolve(makePageWithIds(['a', 'b'], true));
    await mutation;

    expect(refetchQueriesMock).toHaveBeenCalledWith({ queryKey: LIST_KEY, exact: true });
    expect(setQueryDataMock).not.toHaveBeenCalled();
  });

  it('keeps the page-one merge when the mutation target is not in the retained cache', async () => {
    const existing = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c'])],
      [null, { createdAt: '2026-01-01T00:00:00.123456Z', id: 'b' }]
    );
    const fresh = asReviewPage(makePageWithIds(['a', 'b'], true));
    getQueryDataMock.mockReturnValue(existing);
    listForUserQueryMock.mockResolvedValueOnce(fresh);

    await reconcileReviewListForMutation(queryClientStub(), LIST_KEY, {
      scope: 'personal',
      reviewId: 'unlisted',
    });

    expect(refetchQueriesMock).not.toHaveBeenCalled();
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
  });

  it('refetches the exact active list query when the page-one boundary shifted', async () => {
    const existing = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c'])],
      [0, 2]
    );
    getQueryDataMock.mockReturnValue(existing);
    listForUserQueryMock.mockResolvedValueOnce(makePageWithIds(['new', 'a'], true));

    await reconcileReviewListFirstPage(queryClientStub(), LIST_KEY, 'personal');

    expect(refetchQueriesMock).toHaveBeenCalledWith({ queryKey: LIST_KEY, exact: true });
    expect(setQueryDataMock).not.toHaveBeenCalled();
  });

  it('refetches the exact active list query with zero or one retained page', async () => {
    const cases = [
      undefined,
      asListCache([makePageWithIds(['a'])], [0]),
      asListCache([makePageWithIds(['a', 'b']), makePageWithIds(['c'])], [50, 100]),
    ];
    for (const existing of cases) {
      refetchQueriesMock.mockReset();
      getQueryDataMock.mockReturnValue(existing);

      // eslint-disable-next-line no-await-in-loop -- each cache shape is checked in sequence
      await reconcileReviewListFirstPage(queryClientStub(), LIST_KEY, 'personal');

      expect(refetchQueriesMock).toHaveBeenCalledWith({ queryKey: LIST_KEY, exact: true });
      expect(listForUserQueryMock).not.toHaveBeenCalled();
      expect(setQueryDataMock).not.toHaveBeenCalled();
    }
  });

  it('publishes a network failure on the list query while keeping the cached pages', async () => {
    const existing = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c'])],
      [0, 2]
    );
    getQueryDataMock.mockReturnValue(existing);
    listForUserQueryMock.mockRejectedValueOnce(new Error('network down'));

    await expect(
      reconcileReviewListFirstPage(queryClientStub(), LIST_KEY, 'personal')
    ).resolves.toBeUndefined();

    expect(setQueryDataMock).not.toHaveBeenCalled();
    expect(refetchQueriesMock).not.toHaveBeenCalled();
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(queryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: LIST_KEY,
        networkMode: 'always',
        retry: false,
        staleTime: 0,
      })
    );
    const published = queryMock.mock.calls[0]?.[0] as { queryFn: () => Promise<unknown> };
    await expect(published.queryFn()).rejects.toThrow('network down');
    expect(setOptionsMock).toHaveBeenCalledWith(fakeQuery.options);
  });

  it('publishes a reported page failure on the list query while keeping the cached pages', async () => {
    const existing = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c'])],
      [0, 2]
    );
    getQueryDataMock.mockReturnValue(existing);
    listForUserQueryMock.mockResolvedValueOnce({ success: false, reviews: [], error: 'boom' });

    await expect(
      reconcileReviewListFirstPage(queryClientStub(), LIST_KEY, 'personal')
    ).resolves.toBeUndefined();

    expect(setQueryDataMock).not.toHaveBeenCalled();
    expect(refetchQueriesMock).not.toHaveBeenCalled();
    expect(queryMock).toHaveBeenCalledTimes(1);
    const published = queryMock.mock.calls[0]?.[0] as { queryFn: () => Promise<unknown> };
    await expect(published.queryFn()).rejects.toThrow('boom');
  });

  it('routes an offline refresh through the list query so React Query holds it paused', async () => {
    const existing = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c'])],
      [0, 2]
    );
    getQueryDataMock.mockReturnValue(existing);
    onlineManagerMock.isOnline.mockReturnValueOnce(false);
    refetchQueriesMock.mockReturnValueOnce(new Promise(() => undefined));

    await expect(
      reconcileReviewListFirstPage(queryClientStub(), LIST_KEY, 'personal')
    ).resolves.toBeUndefined();

    expect(listForUserQueryMock).not.toHaveBeenCalled();
    expect(refetchQueriesMock).toHaveBeenCalledWith({ queryKey: LIST_KEY, exact: true });
    expect(setQueryDataMock).not.toHaveBeenCalled();
  });

  it('ignores a superseded attempt when refreshes overlap', async () => {
    const existing = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c'])],
      [0, 2]
    );
    const older = Promise.withResolvers<ReviewPage>();
    const newer = Promise.withResolvers<ReviewPage>();
    getQueryDataMock.mockReturnValue(existing);
    listForUserQueryMock.mockImplementationOnce(() => older.promise);
    listForUserQueryMock.mockImplementationOnce(() => newer.promise);
    const updated: ReviewListCacheParam[] = [];
    setQueryDataMock.mockImplementation(
      (_key: unknown, updater: (cache: ReviewListCacheParam) => ReviewListCacheParam) => {
        updated.push(updater(existing));
      }
    );

    const queryClient = queryClientStub();
    const first = reconcileReviewListFirstPage(queryClient, LIST_KEY, 'personal');
    const second = reconcileReviewListFirstPage(queryClient, LIST_KEY, 'personal');
    const freshNewer = { ...makePageWithIds(['a', 'b'], true), total: 2 };
    const freshOlder = { ...makePageWithIds(['a', 'b'], true), total: 1 };
    newer.resolve(freshNewer);
    await second;
    older.resolve(freshOlder);
    await first;

    expect(updated).toHaveLength(1);
    expect(updated[0]?.pages[0]).toBe(freshNewer);
    expect(refetchQueriesMock).not.toHaveBeenCalled();
  });

  it('does not overwrite a newer cache write such as a page-one probe merge', async () => {
    const existing = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c'])],
      [0, 2]
    );
    const probeMerged = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c'])],
      [0, 2]
    );
    const fresh = asReviewPage(makePageWithIds(['a', 'b'], true));
    getQueryDataMock.mockReturnValueOnce(existing).mockReturnValue(probeMerged);
    listForUserQueryMock.mockResolvedValueOnce(fresh);

    await reconcileReviewListFirstPage(queryClientStub(), LIST_KEY, 'personal');

    expect(setQueryDataMock).not.toHaveBeenCalled();
    expect(refetchQueriesMock).not.toHaveBeenCalled();
  });

  it('publishes a network refusal even when a newer cache write landed during the fetch', async () => {
    const existing = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c'])],
      [0, 2]
    );
    const probeMerged = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c'])],
      [0, 2]
    );
    const refusal = new Error('UNAUTHORIZED');
    const pending = Promise.withResolvers<ReviewPage>();
    getQueryDataMock.mockReturnValueOnce(existing).mockReturnValue(probeMerged);
    listForUserQueryMock.mockImplementationOnce(() => pending.promise);
    // The page-one probe writes its merge into the same key while the
    // refresh request is in flight, then the request fails with a refusal.
    const reconcile = reconcileReviewListFirstPage(queryClientStub(), LIST_KEY, 'personal');
    pending.reject(refusal);
    await reconcile;

    expect(setQueryDataMock).not.toHaveBeenCalled();
    expect(refetchQueriesMock).not.toHaveBeenCalled();
    expect(queryMock).toHaveBeenCalledTimes(1);
    const published = queryMock.mock.calls[0]?.[0] as { queryFn: () => Promise<unknown> };
    await expect(published.queryFn()).rejects.toBe(refusal);
    expect(setOptionsMock).toHaveBeenCalledWith(fakeQuery.options);
  });

  it('publishes a reported page refusal even when a newer cache write landed during the fetch', async () => {
    const existing = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c'])],
      [0, 2]
    );
    const probeMerged = asListCache(
      [makePageWithIds(['a', 'b'], true), makePageWithIds(['c'])],
      [0, 2]
    );
    const pending = Promise.withResolvers<ReviewPage>();
    getQueryDataMock.mockReturnValueOnce(existing).mockReturnValue(probeMerged);
    listForUserQueryMock.mockImplementationOnce(() => pending.promise);
    const reconcile = reconcileReviewListFirstPage(queryClientStub(), LIST_KEY, 'personal');
    pending.resolve({ success: false, reviews: [], error: 'forbidden' });
    await reconcile;

    expect(setQueryDataMock).not.toHaveBeenCalled();
    expect(refetchQueriesMock).not.toHaveBeenCalled();
    expect(queryMock).toHaveBeenCalledTimes(1);
    const published = queryMock.mock.calls[0]?.[0] as { queryFn: () => Promise<unknown> };
    await expect(published.queryFn()).rejects.toThrow('forbidden');
  });
});
