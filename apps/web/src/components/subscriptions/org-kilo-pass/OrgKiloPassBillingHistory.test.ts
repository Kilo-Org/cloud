import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { BillingHistoryEntry } from '@/lib/subscriptions/subscription-center';
import type * as OrgKiloPassBillingHistoryModule from './OrgKiloPassBillingHistory';

type BillingHistoryPage = {
  entries: BillingHistoryEntry[];
  cursor: string | null;
  hasMore: boolean;
};

type InfiniteQueryOptions = {
  queryKey: unknown;
  queryFn: (context: { pageParam: string | null }) => Promise<BillingHistoryPage>;
  initialPageParam: string | null;
  getNextPageParam: (page: BillingHistoryPage) => string | undefined;
  enabled: boolean;
};

type InfiniteQueryState = {
  data?: { pages: BillingHistoryPage[] };
  error: Error | null;
  isError: boolean;
  isPending: boolean;
  hasNextPage: boolean | undefined;
  isFetchingNextPage: boolean;
  fetchNextPage: jest.Mock;
  refetch: jest.Mock;
};

type TableProps = {
  variant: string;
  entries: BillingHistoryEntry[];
  hasMore: boolean;
  onLoadMore: () => void;
  isLoading: boolean;
};

const mockBillingHistoryQueryKey = jest.fn((input: { organizationId: string }) => [
  ['organizations', 'kiloPass', 'billingHistory'],
  { input, type: 'query' },
]);
const mockBillingHistoryQuery = jest.fn(
  async (_input: { organizationId: string; cursor?: string }): Promise<BillingHistoryPage> => ({
    entries: [],
    cursor: null,
    hasMore: false,
  })
);
const mockOpenBillingPortal = jest.fn();
let mockInfiniteQueryOptions: InfiniteQueryOptions | undefined;
let mockInfiniteQueryState: InfiniteQueryState;
let mockTableProps: TableProps | undefined;
const mockButtonProps: Array<{ children?: React.ReactNode; onClick?: () => void }> = [];

jest.mock('@tanstack/react-query', () => ({
  useInfiniteQuery: (options: InfiniteQueryOptions) => {
    mockInfiniteQueryOptions = options;
    return mockInfiniteQueryState;
  },
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      kiloPass: {
        billingHistory: { queryKey: mockBillingHistoryQueryKey },
      },
    },
  }),
  useRawTRPCClient: () => ({
    organizations: {
      kiloPass: {
        billingHistory: { query: mockBillingHistoryQuery },
      },
    },
  }),
}));

jest.mock('../useOpenBillingPortal', () => ({
  useOpenBillingPortal: () => ({
    openBillingPortal: mockOpenBillingPortal,
    isOpeningPortal: false,
  }),
}));

jest.mock('lucide-react', () => ({
  RefreshCw: () => null,
}));

jest.mock('@/components/ui/button', () => ({
  Button: (props: { children?: React.ReactNode; onClick?: () => void }) => {
    mockButtonProps.push(props);
    return React.createElement(
      'button',
      { type: 'button', onClick: props.onClick },
      props.children
    );
  },
}));

jest.mock('@/components/ui/skeleton', () => ({
  Skeleton: () => React.createElement('div', { 'data-testid': 'skeleton' }),
}));

jest.mock('@/components/ui/alert', () => ({
  Alert: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', { role: 'alert' }, children),
  AlertTitle: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('h2', null, children),
  AlertDescription: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

jest.mock('@/components/subscriptions/BillingHistoryTable', () => ({
  BillingHistoryTable: (props: TableProps) => {
    mockTableProps = props;
    return null;
  },
}));

jest.mock('./OrgKiloPassBillingHistoryCard', () => ({
  OrgKiloPassBillingHistoryCard: ({
    children,
    action,
  }: {
    children?: React.ReactNode;
    action?: React.ReactNode;
  }) => React.createElement('div', null, action, children),
}));

function entry(id: string): BillingHistoryEntry {
  return {
    kind: 'credits',
    id,
    date: '2026-01-01T00:00:00.000Z',
    amountMicrodollars: -100,
    description: id,
  };
}

function page(ids: string[], cursor: string | null, hasMore: boolean): BillingHistoryPage {
  return { entries: ids.map(entry), cursor, hasMore };
}

let OrgKiloPassBillingHistory: typeof OrgKiloPassBillingHistoryModule.OrgKiloPassBillingHistory;

beforeAll(async () => {
  ({ OrgKiloPassBillingHistory } = await import('./OrgKiloPassBillingHistory'));
});

beforeEach(() => {
  mockBillingHistoryQueryKey.mockClear();
  mockBillingHistoryQuery.mockClear();
  mockOpenBillingPortal.mockClear();
  mockButtonProps.length = 0;
  mockInfiniteQueryOptions = undefined;
  mockTableProps = undefined;
  mockInfiniteQueryState = {
    data: { pages: [page(['one'], 'cursor-2', true), page(['two'], null, false)] },
    error: null,
    isError: false,
    isPending: false,
    hasNextPage: true,
    isFetchingNextPage: false,
    fetchNextPage: jest.fn(),
    refetch: jest.fn(),
  };
});

function renderHistory(organizationId: string) {
  return renderToStaticMarkup(createElement(OrgKiloPassBillingHistory, { organizationId }));
}

describe('OrgKiloPassBillingHistory useInfiniteQuery wiring', () => {
  it('keys the infinite query by the existing tRPC billing history queryKey', () => {
    renderHistory('00000000-0000-4000-8000-000000000001');

    expect(mockBillingHistoryQueryKey).toHaveBeenCalledWith({
      organizationId: '00000000-0000-4000-8000-000000000001',
    });
    expect(mockInfiniteQueryOptions?.queryKey).toEqual(
      mockBillingHistoryQueryKey.mock.results[0]?.value
    );
    expect(mockInfiniteQueryOptions?.initialPageParam).toBeNull();
    expect(mockInfiniteQueryOptions?.enabled).toBe(true);
  });

  it('fetches page 1 without a cursor and later pages with the cursor', async () => {
    renderHistory('00000000-0000-4000-8000-000000000001');
    const options = mockInfiniteQueryOptions;
    if (!options) throw new Error('Query options missing');

    await options.queryFn({ pageParam: null });
    expect(mockBillingHistoryQuery).toHaveBeenLastCalledWith({
      organizationId: '00000000-0000-4000-8000-000000000001',
      cursor: undefined,
    });

    await options.queryFn({ pageParam: 'cursor-2' });
    expect(mockBillingHistoryQuery).toHaveBeenLastCalledWith({
      organizationId: '00000000-0000-4000-8000-000000000001',
      cursor: 'cursor-2',
    });
  });

  it('derives the next cursor only when more pages exist', () => {
    renderHistory('00000000-0000-4000-8000-000000000001');
    const options = mockInfiniteQueryOptions;
    if (!options) throw new Error('Query options missing');

    expect(options.getNextPageParam(page([], 'next', true))).toBe('next');
    expect(options.getNextPageParam(page([], 'next', false))).toBeUndefined();
    expect(options.getNextPageParam(page([], null, true))).toBeUndefined();
  });

  it('flattens loaded pages and guards fetchNextPage', () => {
    renderHistory('00000000-0000-4000-8000-000000000001');

    expect(mockTableProps?.entries.map(item => item.id)).toEqual(['one', 'two']);
    expect(mockTableProps?.hasMore).toBe(true);
    expect(mockTableProps?.isLoading).toBe(false);

    mockTableProps?.onLoadMore();
    expect(mockInfiniteQueryState.fetchNextPage).toHaveBeenCalledTimes(1);

    mockInfiniteQueryState.isFetchingNextPage = true;
    mockTableProps?.onLoadMore();
    expect(mockInfiniteQueryState.fetchNextPage).toHaveBeenCalledTimes(1);

    mockInfiniteQueryState.isFetchingNextPage = false;
    mockInfiniteQueryState.hasNextPage = false;
    mockTableProps?.onLoadMore();
    expect(mockInfiniteQueryState.fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('uses per-organization cache keys so organization changes are isolated', () => {
    renderHistory('00000000-0000-4000-8000-000000000001');
    const firstKey = mockInfiniteQueryOptions?.queryKey;
    renderHistory('00000000-0000-4000-8000-000000000002');
    const secondKey = mockInfiniteQueryOptions?.queryKey;

    expect(firstKey).not.toEqual(secondKey);
    expect(mockBillingHistoryQueryKey).toHaveBeenNthCalledWith(1, {
      organizationId: '00000000-0000-4000-8000-000000000001',
    });
    expect(mockBillingHistoryQueryKey).toHaveBeenNthCalledWith(2, {
      organizationId: '00000000-0000-4000-8000-000000000002',
    });
  });

  it('renders a retry action when the query errors', () => {
    mockInfiniteQueryState = {
      ...mockInfiniteQueryState,
      data: undefined,
      error: new Error('billing unavailable'),
      isError: true,
      isPending: false,
    };

    const markup = renderHistory('00000000-0000-4000-8000-000000000001');

    expect(markup).toContain('billing unavailable');
    const retry = mockButtonProps.find(props => props.children === 'Retry');
    retry?.onClick?.();
    expect(mockInfiniteQueryState.refetch).toHaveBeenCalledTimes(1);
  });

  it('disables the query when no organization is selected', () => {
    renderHistory('');

    expect(mockInfiniteQueryOptions?.enabled).toBe(false);
  });
});
