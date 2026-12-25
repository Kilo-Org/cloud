import { createElement } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act } from '@/test/renderer';
import { createTestQueryClient, renderWithProviders } from '@/test/render-with-providers';

import { REVIEW_POLL_MAX_CONSECUTIVE_FAILURES, useReviewDetail } from './use-code-reviews';

vi.hoisted(() => {
  // TanStack Query captures `typeof window === 'undefined'` at module load and
  // refuses to schedule refetch intervals in that server environment. This
  // suite mounts a real QueryClient under node, so expose a window before the
  // module graph evaluates.
  if ((globalThis as { window?: unknown }).window === undefined) {
    Object.defineProperty(globalThis, 'window', { value: globalThis, configurable: true });
  }
});

const realSetImmediate = vi.hoisted(() => globalThis.setImmediate);
const getQueryMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    codeReviews: {
      get: {
        queryKey: (input: { reviewId: string }) => ['codeReviews', 'get', input],
        queryOptions: (input: { reviewId: string }) => ({
          queryKey: ['codeReviews', 'get', input],
          queryFn: () => getQueryMock(input.reviewId),
        }),
      },
    },
  }),
  trpcClient: { codeReviews: {} },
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

type Probe = { current: ReturnType<typeof useReviewDetail> | undefined };

function Harness({ reviewId, probe }: { reviewId: string; probe: Probe }) {
  probe.current = useReviewDetail(reviewId);
  return null;
}

function runningReview() {
  return { success: true, review: { status: 'running' } };
}

function flush(ms = 0) {
  return act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** Let the real scheduler run pending React work while fake timers hold time still. */
async function yieldToReact() {
  await act(async () => {
    await new Promise<void>(resolve => {
      realSetImmediate(resolve);
    });
  });
}

/** Advance one poll interval and settle React Query notifications and effects. */
async function pollTick(ms = 5000) {
  await flush(ms);
  for (let pass = 0; pass < 3; pass += 1) {
    // eslint-disable-next-line no-await-in-loop -- each pass advances one React schedule layer
    await flush(1);
    // eslint-disable-next-line no-await-in-loop -- pair each fake-timer flush with a real scheduler turn
    await yieldToReact();
  }
}

async function mount(reviewId = 'review-1') {
  const probe: Probe = { current: undefined };
  const rendered = await renderWithProviders(createElement(Harness, { reviewId, probe }), {
    queryClient: createTestQueryClient(),
  });
  return { ...rendered, probe };
}

describe('useReviewDetail sustained failure polling', () => {
  beforeEach(() => {
    getQueryMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stops polling once consecutive failed polls reach the bound', async () => {
    vi.useFakeTimers();
    getQueryMock.mockResolvedValue(runningReview());
    const { unmount } = await mount();

    await flush();
    expect(getQueryMock).toHaveBeenCalledTimes(1);

    getQueryMock.mockRejectedValue(new Error('backend down'));
    for (let attempt = 1; attempt <= REVIEW_POLL_MAX_CONSECUTIVE_FAILURES; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- polling advances on fake-timer ticks
      await pollTick();
      expect(getQueryMock).toHaveBeenCalledTimes(attempt + 1);
    }

    // Past the bound the 5-second interval is disarmed instead of retrying forever.
    await flush(30_000);
    expect(getQueryMock).toHaveBeenCalledTimes(1 + REVIEW_POLL_MAX_CONSECUTIVE_FAILURES);
    unmount();
  });

  it('keeps polling after a transient failure and resets on a delivered response', async () => {
    vi.useFakeTimers();
    getQueryMock.mockResolvedValue(runningReview());
    const { unmount } = await mount();

    await flush();
    expect(getQueryMock).toHaveBeenCalledTimes(1);

    getQueryMock.mockRejectedValueOnce(new Error('transient'));
    await pollTick();
    expect(getQueryMock).toHaveBeenCalledTimes(2);

    getQueryMock.mockResolvedValue(runningReview());
    await pollTick();
    expect(getQueryMock).toHaveBeenCalledTimes(3);

    // The delivered response reset the failure streak, so polling continues.
    await pollTick();
    expect(getQueryMock).toHaveBeenCalledTimes(4);
    unmount();
  });

  it('resumes polling after a successful manual refetch following the bound', async () => {
    vi.useFakeTimers();
    getQueryMock.mockResolvedValue(runningReview());
    const { probe, unmount } = await mount();

    await flush();
    getQueryMock.mockRejectedValue(new Error('backend down'));
    for (let attempt = 0; attempt < REVIEW_POLL_MAX_CONSECUTIVE_FAILURES; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- polling advances on fake-timer ticks
      await pollTick();
    }
    await flush(10_000);
    expect(getQueryMock).toHaveBeenCalledTimes(1 + REVIEW_POLL_MAX_CONSECUTIVE_FAILURES);

    getQueryMock.mockResolvedValue(runningReview());
    await act(async () => {
      await probe.current?.refetch();
    });
    await pollTick(0);
    expect(getQueryMock).toHaveBeenCalledTimes(2 + REVIEW_POLL_MAX_CONSECUTIVE_FAILURES);

    await flush(5000);
    expect(getQueryMock).toHaveBeenCalledTimes(3 + REVIEW_POLL_MAX_CONSECUTIVE_FAILURES);
    unmount();
  });

  it('keeps polling stopped when a manual refetch fails at the bound', async () => {
    vi.useFakeTimers();
    getQueryMock.mockResolvedValue(runningReview());
    const { probe, unmount } = await mount();

    await flush();
    getQueryMock.mockRejectedValue(new Error('backend down'));
    for (let attempt = 0; attempt < REVIEW_POLL_MAX_CONSECUTIVE_FAILURES; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- polling advances on fake-timer ticks
      await pollTick();
    }
    expect(getQueryMock).toHaveBeenCalledTimes(1 + REVIEW_POLL_MAX_CONSECUTIVE_FAILURES);

    await act(async () => {
      await probe.current?.refetch().catch(() => undefined);
    });
    await pollTick(0);
    expect(getQueryMock).toHaveBeenCalledTimes(2 + REVIEW_POLL_MAX_CONSECUTIVE_FAILURES);

    await pollTick(15_000);
    expect(getQueryMock).toHaveBeenCalledTimes(2 + REVIEW_POLL_MAX_CONSECUTIVE_FAILURES);
    unmount();
  });

  it('resets the failure streak when the review id changes', async () => {
    vi.useFakeTimers();
    getQueryMock.mockResolvedValue(runningReview());
    const { renderer, queryClient, probe, unmount } = await mount('review-1');

    await flush();
    getQueryMock.mockRejectedValue(new Error('backend down'));
    for (let attempt = 0; attempt < REVIEW_POLL_MAX_CONSECUTIVE_FAILURES; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- polling advances on fake-timer ticks
      await pollTick();
    }
    await flush(10_000);
    const callsAtBound = getQueryMock.mock.calls.length;
    expect(callsAtBound).toBe(1 + REVIEW_POLL_MAX_CONSECUTIVE_FAILURES);

    getQueryMock.mockResolvedValue(runningReview());
    act(() => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(Harness, { reviewId: 'review-2', probe })
        )
      );
    });
    await pollTick(0);
    expect(getQueryMock).toHaveBeenCalledTimes(callsAtBound + 1);

    // The new review gets a full failure budget instead of inheriting the old
    // review's exhausted streak.
    getQueryMock.mockRejectedValue(new Error('backend down'));
    await pollTick();
    expect(getQueryMock).toHaveBeenCalledTimes(callsAtBound + 2);
    unmount();
  });
});
