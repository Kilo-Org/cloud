import { createElement, useState } from 'react';
import { environmentManager } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestQueryClient, renderWithProviders } from '@/test/render-with-providers';
import { act } from '@/test/renderer';

import { useReviewDetail } from './use-code-reviews';

const state = vi.hoisted(() => ({
  getReview: vi.fn(),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    codeReviews: {
      get: {
        queryKey: (input: { reviewId: string }) => ['codeReviews', 'get', input],
        queryOptions: (input: { reviewId: string }) => ({
          queryKey: ['codeReviews', 'get', input],
          queryFn: () => state.getReview(input),
        }),
      },
    },
  }),
  trpcClient: { codeReviews: {} },
}));

vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  PERSONAL_SCOPE: 'personal',
}));

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/i18n', () => ({
  i18n: { t: (key: string) => key },
}));

vi.mock('@kilocode/app-shared/code-review', () => ({
  hasInFlightReview: (reviews: { status: string }[]) =>
    reviews.some(review => review.status === 'running'),
  isInFlightReviewStatus: (status: string) => status === 'running',
}));

const RUNNING_REVIEW = { success: true, review: { status: 'running' } } as const;

const isServerAtImport = environmentManager.isServer();

type DetailQuery = ReturnType<typeof useReviewDetail>;

let latest: DetailQuery | undefined = undefined;
const setReviewId = { current: (_reviewId: string): void => undefined };

function DetailHost() {
  const [reviewId, setReviewIdState] = useState('review-1');
  setReviewId.current = setReviewIdState;
  latest = useReviewDetail(reviewId);
  return createElement('DetailHost');
}

async function flushScheduler(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => {
      setImmediate(resolve);
    });
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    // Drain zero-delay work queued by the settle so its effects run before the
    // next poll interval.
    await vi.advanceTimersByTimeAsync(0);
  });
  await flushScheduler();
}

async function advanceToFailureBound(): Promise<void> {
  await advance(5000);
  await advance(5000);
  await advance(5000);
}

beforeEach(() => {
  state.getReview.mockReset();
  latest = undefined;
});

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  environmentManager.setIsServer(() => isServerAtImport);
});

describe('useReviewDetail mounted polling', () => {
  it('bounds sustained failed polls and resumes after a successful refresh', async () => {
    environmentManager.setIsServer(() => false);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    state.getReview
      .mockResolvedValueOnce(RUNNING_REVIEW)
      .mockRejectedValue(new Error('network down'));
    const queryClient = createTestQueryClient();
    const { unmount } = await renderWithProviders(createElement(DetailHost), { queryClient });
    await advance(0);

    expect(state.getReview).toHaveBeenCalledTimes(1);
    expect(latest?.data).toEqual(RUNNING_REVIEW);

    // Three consecutive failed polls advance the streak to the bound.
    await advanceToFailureBound();
    expect(state.getReview).toHaveBeenCalledTimes(4);

    // Past the bound no further poll is scheduled during the outage.
    await advance(5000 * 4);
    expect(state.getReview).toHaveBeenCalledTimes(4);

    // A successful external refresh resets the streak and re-arms polling.
    state.getReview.mockResolvedValueOnce(RUNNING_REVIEW);
    await act(async () => {
      await latest?.refetch();
    });
    await flushScheduler();
    expect(state.getReview).toHaveBeenCalledTimes(5);

    await advance(5000);
    expect(state.getReview).toHaveBeenCalledTimes(6);

    unmount();
  });

  it('resets the failure budget when the reviewId changes', async () => {
    environmentManager.setIsServer(() => false);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const callsByReview = new Map<string, number>();
    state.getReview.mockImplementation((input: { reviewId: string }) => {
      const calls = (callsByReview.get(input.reviewId) ?? 0) + 1;
      callsByReview.set(input.reviewId, calls);
      return calls === 1
        ? Promise.resolve(RUNNING_REVIEW)
        : Promise.reject(new Error('network down'));
    });
    const queryClient = createTestQueryClient();
    const { unmount } = await renderWithProviders(createElement(DetailHost), { queryClient });
    await advance(0);

    expect(state.getReview).toHaveBeenCalledTimes(1);
    await advanceToFailureBound();
    expect(state.getReview).toHaveBeenCalledTimes(4);
    await advance(5000 * 4);
    expect(state.getReview).toHaveBeenCalledTimes(4);

    // Switching reviews starts with a fresh budget immediately, so the new
    // review is polled even though the previous one exhausted its bound.
    await act(() => {
      setReviewId.current('review-2');
    });
    await advance(0);
    expect(state.getReview).toHaveBeenCalledTimes(5);
    expect(latest?.data).toEqual(RUNNING_REVIEW);

    await advance(5000);
    expect(state.getReview).toHaveBeenCalledTimes(6);

    unmount();
  });
});
