import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { useCreditDeductionHistory } from './use-personal-credits';

type Cursor = { createdAt: string; id: string };

type DeductionHistoryPage = {
  deductions: {
    id: string;
    date: string;
    description: string;
    amount_mUsd: number;
    kind: 'deduction' | 'adjustment' | 'balance_neutral';
    expiry: 'expired' | 'voided' | null;
    reason: null;
    planName: null;
    purchase: null;
  }[];
  hasMore: boolean;
  nextCursor: Cursor | null;
};

const mocks = vi.hoisted(() => ({
  received: [] as unknown[],
  pageFn: (_pageParam: unknown): DeductionHistoryPage => ({
    deductions: [],
    hasMore: false,
    nextCursor: null,
  }),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    user: {
      getCreditDeductionHistory: {
        infiniteQueryOptions: (input: unknown, options: Record<string, unknown>) => ({
          ...options,
          queryKey: ['user', 'getCreditDeductionHistory', input],
          initialPageParam: undefined,
          queryFn: ({ pageParam }: { pageParam: unknown }) => {
            mocks.received.push(pageParam);
            return mocks.pageFn(pageParam);
          },
        }),
      },
    },
  }),
}));

function deductionPage(index: number, cursor: Cursor): DeductionHistoryPage {
  return {
    deductions: [
      {
        id: `deduction-${index}`,
        date: `2026-11-${String(index).padStart(2, '0')}T10:00:00.000000Z`,
        description: 'Usage charge',
        amount_mUsd: -1_000_000,
        kind: 'deduction',
        expiry: null,
        reason: null,
        planName: null,
        purchase: null,
      },
    ],
    hasMore: true,
    nextCursor: cursor,
  };
}

const latest: { current?: ReturnType<typeof useCreditDeductionHistory> } = {};

function Probe() {
  latest.current = useCreditDeductionHistory(true);
  return null;
}

beforeEach(() => {
  latest.current = undefined;
  mocks.received.length = 0;
  mocks.pageFn = () => ({ deductions: [], hasMore: false, nextCursor: null });
});

describe('useCreditDeductionHistory', () => {
  it('passes each page cursor through and stops at the retention bound', async () => {
    const cursors: Cursor[] = Array.from({ length: 5 }, (_, index) => ({
      createdAt: `2026-11-0${index + 1}T10:00:00.000000Z`,
      id: `00000000-0000-4000-8000-00000000000${index + 1}`,
    }));
    mocks.pageFn = pageParam => {
      const pageIndex =
        pageParam === undefined
          ? 0
          : cursors.findIndex(cursor => cursor.id === (pageParam as Cursor).id) + 1;
      const nextCursor = cursors[Math.min(pageIndex, cursors.length - 1)] ?? cursors[0];
      if (!nextCursor) {
        throw new Error('expected a cursor for the page');
      }
      return deductionPage(pageIndex + 1, nextCursor);
    };

    const { unmount } = await renderWithProviders(createElement(Probe));
    await waitFor(() => latest.current?.query.status === 'success');

    expect(mocks.received).toEqual([undefined]);
    expect(latest.current?.deductions.map(row => row.id)).toEqual(['deduction-1']);
    expect(latest.current?.query.hasNextPage).toBe(true);
    expect(latest.current?.isRetentionLimited).toBe(false);

    async function loadNextPage() {
      await act(async () => {
        await latest.current?.query.fetchNextPage();
      });
    }
    await loadNextPage();
    await loadNextPage();
    await loadNextPage();
    await loadNextPage();

    await waitFor(() => latest.current?.deductions.length === 5);
    expect(mocks.received).toEqual([undefined, cursors[0], cursors[1], cursors[2], cursors[3]]);
    expect(latest.current?.deductions.map(row => row.id)).toEqual([
      'deduction-1',
      'deduction-2',
      'deduction-3',
      'deduction-4',
      'deduction-5',
    ]);
    expect(latest.current?.query.hasNextPage).toBe(false);
    expect(latest.current?.hasMore).toBe(false);
    expect(latest.current?.isRetentionLimited).toBe(true);

    await loadNextPage();
    expect(mocks.received).toHaveLength(5);

    unmount();
  });

  it('stops without a retention notice when the server reports the last page', async () => {
    const nextCursor: Cursor = {
      createdAt: '2026-11-01T10:00:00.000000Z',
      id: '00000000-0000-4000-8000-000000000001',
    };
    mocks.pageFn = pageParam =>
      pageParam === undefined
        ? deductionPage(1, nextCursor)
        : {
            deductions: [
              {
                id: 'deduction-2',
                date: '2026-10-31T10:00:00.000000Z',
                description: 'Usage charge',
                amount_mUsd: -1_000_000,
                kind: 'deduction',
                expiry: null,
                reason: null,
                planName: null,
                purchase: null,
              },
            ],
            hasMore: false,
            nextCursor: null,
          };

    const { unmount } = await renderWithProviders(createElement(Probe));
    await waitFor(() => latest.current?.query.status === 'success');

    await act(async () => {
      await latest.current?.query.fetchNextPage();
    });
    await waitFor(() => latest.current?.deductions.length === 2);

    expect(mocks.received).toEqual([undefined, nextCursor]);
    expect(latest.current?.query.hasNextPage).toBe(false);
    expect(latest.current?.hasMore).toBe(false);
    expect(latest.current?.isRetentionLimited).toBe(false);

    unmount();
  });

  it('reads a server that predates the procedure as an empty first page', async () => {
    mocks.pageFn = () => {
      throw Object.assign(
        new Error('No "query"-procedure on path "user.getCreditDeductionHistory"'),
        { data: { code: 'NOT_FOUND' } }
      );
    };

    const { unmount } = await renderWithProviders(createElement(Probe));
    await waitFor(() => latest.current?.query.status === 'success');

    expect(latest.current?.deductions).toEqual([]);
    expect(latest.current?.query.isError).toBe(false);
    expect(latest.current?.hasMore).toBe(false);
    expect(latest.current?.isRetentionLimited).toBe(false);

    unmount();
  });
});
