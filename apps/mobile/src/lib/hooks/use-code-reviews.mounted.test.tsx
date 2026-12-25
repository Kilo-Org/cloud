import { createElement } from 'react';
import { environmentManager, onlineManager, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act } from '@/test/renderer';
import { createTestQueryClient, renderWithProviders } from '@/test/render-with-providers';

import { useReviewDetail } from './use-code-reviews';

type ReviewDetailResult = {
  success: boolean;
  review: { id: string; status: string };
};

const getReviewMock = vi.hoisted(() =>
  vi.fn<(input: { reviewId: string }) => Promise<ReviewDetailResult>>()
);

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    codeReviews: {
      get: {
        queryOptions: (input: { reviewId: string }) => ({
          queryKey: ['codeReviews', 'get', input],
          queryFn: () => getReviewMock(input),
        }),
      },
      listForUser: { queryKey: () => ['codeReviews', 'listForUser'] },
      listForOrganization: {
        queryKey: (input: { organizationId: string }) => [
          'codeReviews',
          'listForOrganization',
          input,
        ],
      },
    },
  }),
  trpcClient: {
    codeReviews: {
      listForUser: { query: vi.fn() },
      listForOrganization: { query: vi.fn() },
      cancel: { mutate: vi.fn() },
      retrigger: { mutate: vi.fn() },
    },
    personalReviewAgent: { createManualReviewJob: { mutate: vi.fn() } },
    organizations: { reviewAgent: { createManualReviewJob: { mutate: vi.fn() } } },
  },
}));

vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  PERSONAL_SCOPE: 'personal',
}));

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

type Probe = {
  latest: ReturnType<typeof useReviewDetail> | null;
};

function DetailProbe({ reviewId, probe }: { reviewId: string; probe: Probe }) {
  probe.latest = useReviewDetail(reviewId);
  return null;
}

function runningReview(reviewId: string): ReviewDetailResult {
  return { success: true, review: { id: reviewId, status: 'running' } };
}

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function mount(reviewId: string, probe: Probe) {
  const queryClient = createTestQueryClient();
  const rendered = await renderWithProviders(createElement(DetailProbe, { reviewId, probe }), {
    queryClient,
  });
  await flush();
  await flush();
  return rendered;
}

async function advancePoll(): Promise<void> {
  await flush(5000);
  // Let the poll's rejection settle and the hook's effect apply the new
  // failure count before time advances toward the next interval tick.
  await flush(1);
}

const isServerAtImport = environmentManager.isServer();

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // Mounted tests run in Node, where TanStack Query defaults to server mode and
  // never schedules interval timers; treat this tree as a client so the
  // hook's refetchInterval is exercised end to end.
  environmentManager.setIsServer(() => false);
  onlineManager.setOnline(true);
  vi.useFakeTimers();
  getReviewMock.mockReset();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  environmentManager.setIsServer(() => isServerAtImport);
  onlineManager.setOnline(true);
});

describe('useReviewDetail polling failure bound', () => {
  it('stops after three consecutive failed polls while cached data still looks in flight', async () => {
    getReviewMock.mockResolvedValueOnce(runningReview('review-1'));
    getReviewMock.mockRejectedValue(new Error('offline'));
    const probe: Probe = { latest: null };
    const { unmount } = await mount('review-1', probe);

    expect(getReviewMock).toHaveBeenCalledTimes(1);
    expect(probe.latest?.data).toEqual(runningReview('review-1'));

    for (let poll = 0; poll < 3; poll += 1) {
      // eslint-disable-next-line no-await-in-loop -- each poll needs its own React commit before the next timer
      await advancePoll();
    }
    expect(getReviewMock).toHaveBeenCalledTimes(4);

    await flush(30_000);
    expect(getReviewMock).toHaveBeenCalledTimes(4);
    expect(probe.latest?.data).toEqual(runningReview('review-1'));
    unmount();
  });

  it('keeps polling after transient failures and resets the streak on fresh data', async () => {
    getReviewMock
      .mockResolvedValueOnce(runningReview('review-1'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(runningReview('review-1'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(runningReview('review-1'));
    const probe: Probe = { latest: null };
    const { unmount } = await mount('review-1', probe);

    for (let poll = 0; poll < 5; poll += 1) {
      // eslint-disable-next-line no-await-in-loop -- each poll needs its own React commit before the next timer
      await advancePoll();
    }

    // The fresh page cleared the first failure, so the next two failures stay
    // below the bound and the following poll still runs.
    expect(getReviewMock).toHaveBeenCalledTimes(6);
    unmount();
  });

  it('resumes polling after a manual refetch delivers fresh data past the bound', async () => {
    getReviewMock.mockResolvedValueOnce(runningReview('review-1'));
    getReviewMock.mockRejectedValue(new Error('offline'));
    const probe: Probe = { latest: null };
    const { unmount } = await mount('review-1', probe);

    for (let poll = 0; poll < 3; poll += 1) {
      // eslint-disable-next-line no-await-in-loop -- each poll needs its own React commit before the next timer
      await advancePoll();
    }
    await flush(10_000);
    expect(getReviewMock).toHaveBeenCalledTimes(4);

    getReviewMock.mockResolvedValue(runningReview('review-1'));
    await act(async () => {
      await probe.latest?.refetch();
    });
    await flush();
    expect(getReviewMock).toHaveBeenCalledTimes(5);

    await advancePoll();
    expect(getReviewMock).toHaveBeenCalledTimes(6);
    unmount();
  });

  it('resets the failure streak when the review id changes', async () => {
    getReviewMock.mockResolvedValueOnce(runningReview('review-1'));
    getReviewMock.mockRejectedValue(new Error('offline'));
    const probe: Probe = { latest: null };
    const { renderer, queryClient, unmount } = await mount('review-1', probe);

    for (let poll = 0; poll < 3; poll += 1) {
      // eslint-disable-next-line no-await-in-loop -- each poll needs its own React commit before the next timer
      await advancePoll();
    }
    expect(getReviewMock).toHaveBeenCalledTimes(4);

    getReviewMock.mockResolvedValue(runningReview('review-2'));
    await act(async () => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(DetailProbe, { reviewId: 'review-2', probe })
        )
      );
      await vi.advanceTimersByTimeAsync(0);
    });
    await flush();
    await flush();
    expect(getReviewMock).toHaveBeenCalledTimes(5);
    expect(probe.latest?.data).toEqual(runningReview('review-2'));

    await advancePoll();
    expect(getReviewMock).toHaveBeenCalledTimes(6);
    unmount();
  });
});
