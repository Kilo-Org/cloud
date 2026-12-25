import { createElement } from 'react';
import { environmentManager, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { useReviewDetail } from './use-code-reviews';

const detailQuery = vi.hoisted(() => ({
  fn: vi.fn<(reviewId: string) => Promise<unknown>>(),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    codeReviews: {
      get: {
        queryKey: (input: { reviewId: string }) => ['codeReviews', 'get', input],
        queryOptions: (input: { reviewId: string }) => ({
          queryKey: ['codeReviews', 'get', input],
          queryFn: () => detailQuery.fn(input.reviewId),
        }),
      },
    },
  }),
  trpcClient: {
    codeReviews: {
      listForUser: { query: vi.fn() },
      listForOrganization: { query: vi.fn() },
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
  announcingToast: { error: vi.fn() },
}));

vi.mock('@/i18n', () => ({
  i18n: { t: (key: string) => key },
}));

const POLL_INTERVAL_MS = 5000;
const MAX_FAILURES = 3;

function runningDetail(reviewId: string) {
  return { success: true, review: { id: reviewId, status: 'running' } };
}

type DetailResult = ReturnType<typeof useReviewDetail>;

type Holder = { current: DetailResult | null };

type ProbeProps = { reviewId: string; holder: Holder };

function DetailProbe({ reviewId, holder }: ProbeProps) {
  holder.current = useReviewDetail(reviewId);
  return null;
}

async function flush() {
  for (let i = 0; i < 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop -- settle React Query's scheduler and React effects in order
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await flush();
}

describe('useReviewDetail mounted polling', () => {
  const cleanups: (() => void)[] = [];

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    // The mounted test runs in node (no `window`), where React Query treats the
    // runtime as a server and skips arming refetch timers unless told otherwise.
    environmentManager.setIsServer(() => false);
    vi.useFakeTimers();
    detailQuery.fn.mockReset();
  });

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) {
      cleanup();
    }
    environmentManager.setIsServer(
      () => (globalThis as { window?: unknown }).window === undefined || 'Deno' in globalThis
    );
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('stops polling at the failure bound while retaining data and resumes after a successful refresh', async () => {
    detailQuery.fn.mockResolvedValueOnce(runningDetail('review-1'));
    detailQuery.fn.mockRejectedValue(new Error('backend down'));
    const holder: Holder = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(DetailProbe, { reviewId: 'review-1', holder })
    );
    cleanups.push(unmount);
    await flush();

    expect(detailQuery.fn).toHaveBeenCalledTimes(1);
    expect(holder.current?.data).toEqual(runningDetail('review-1'));

    for (let failures = 1; failures <= MAX_FAILURES; failures += 1) {
      // eslint-disable-next-line no-await-in-loop -- each poll failure settles before the next tick
      await advance(POLL_INTERVAL_MS);
      expect(detailQuery.fn).toHaveBeenCalledTimes(1 + failures);
      // React Query retains the last successful detail across failed refetches.
      expect(holder.current?.data).toEqual(runningDetail('review-1'));
    }

    await advance(POLL_INTERVAL_MS * 4);
    expect(detailQuery.fn).toHaveBeenCalledTimes(1 + MAX_FAILURES);

    detailQuery.fn.mockResolvedValueOnce(runningDetail('review-1'));
    await act(async () => {
      await holder.current?.refetch();
    });
    await flush();
    expect(detailQuery.fn).toHaveBeenCalledTimes(2 + MAX_FAILURES);

    await advance(POLL_INTERVAL_MS);
    expect(detailQuery.fn).toHaveBeenCalledTimes(3 + MAX_FAILURES);
  });

  it('resets the failure budget when reviewId changes so polling resumes for a cached in-flight review', async () => {
    let review2Calls = 0;
    let review1Calls = 0;
    detailQuery.fn.mockImplementation(reviewId => {
      if (reviewId === 'review-2') {
        review2Calls += 1;
        if (review2Calls === 1) {
          return Promise.resolve(runningDetail('review-2'));
        }
        return Promise.reject(new Error('review-2 down'));
      }
      review1Calls += 1;
      if (review1Calls === 1) {
        return Promise.resolve(runningDetail('review-1'));
      }
      return Promise.reject(new Error('review-1 down'));
    });

    const holder: Holder = { current: null };
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(DetailProbe, { reviewId: 'review-2', holder })
    );
    cleanups.push(unmount);
    await flush();

    // One failed poll leaves review-2 cached with running data and an error that
    // is newer than its last successful delivery.
    await advance(POLL_INTERVAL_MS);
    expect(review2Calls).toBe(2);
    expect(holder.current?.data).toEqual(runningDetail('review-2'));

    act(() => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(DetailProbe, { reviewId: 'review-1', holder })
        )
      );
    });
    await flush();
    expect(detailQuery.fn).toHaveBeenCalledTimes(3);
    expect(holder.current?.data).toEqual(runningDetail('review-1'));

    for (let failures = 0; failures < MAX_FAILURES; failures += 1) {
      // eslint-disable-next-line no-await-in-loop -- drive review-1 to the failure bound
      await advance(POLL_INTERVAL_MS);
    }
    expect(review1Calls).toBe(1 + MAX_FAILURES);
    expect(detailQuery.fn).toHaveBeenCalledTimes(3 + MAX_FAILURES);
    await advance(POLL_INTERVAL_MS * 4);
    expect(detailQuery.fn).toHaveBeenCalledTimes(3 + MAX_FAILURES);

    act(() => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(DetailProbe, { reviewId: 'review-2', holder })
        )
      );
    });
    await flush();
    expect(holder.current?.data).toEqual(runningDetail('review-2'));
    // Switching back starts review-2 with a fresh failure budget: its next poll
    // runs even though its last settle before the switch was an error.
    const callsBeforePoll = detailQuery.fn.mock.calls.length;
    await advance(POLL_INTERVAL_MS);
    expect(detailQuery.fn).toHaveBeenCalledTimes(callsBeforePoll + 1);
  });
});
