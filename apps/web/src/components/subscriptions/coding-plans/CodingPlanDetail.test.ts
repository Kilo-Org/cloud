import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient } from '@tanstack/react-query';
import { createTRPCClient, httpBatchLink } from '@trpc/client';
import { initTRPC } from '@trpc/server';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { z } from 'zod';
import { CodingPlanDetail } from './CodingPlanDetail';

type QueryOptions = {
  queryKey: unknown[];
  enabled?: boolean;
  retry?: (failureCount: number, error: unknown) => boolean;
};

type QueryState = {
  data: unknown;
  isLoading: boolean;
  isError: boolean;
  isSuccess: boolean;
  error?: unknown;
  refetch: jest.Mock;
};

type CapturedButton = {
  label: string;
  onClick?: () => void;
};

type CursorPaginationOptions = {
  initialData: unknown;
  fetchMore: (cursor: string) => Promise<unknown>;
  resetKey: unknown;
};

const mockUseQuery = jest.fn((_options: QueryOptions): QueryState => makeLazyQuery());
const mockGetSubscriptionDetailQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['detail', input],
}));
const mockGetBillingHistoryQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['billing', input],
}));
const mockGetUsageQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['usage', input],
}));
const mockFetchMoreBilling = jest.fn(async () => ({
  entries: [],
  cursor: null,
  hasMore: false,
}));
const mockButtons: CapturedButton[] = [];
const mockUsageProps: Array<{
  subscriptionId: string;
  variant: string;
  query?: unknown;
}> = [];
let mockCursorPaginationOptions: CursorPaginationOptions | undefined;

jest.mock('@tanstack/react-query', () => {
  const actual = jest.requireActual('@tanstack/react-query');
  return {
    ...actual,
    useQuery: (options: QueryOptions) => mockUseQuery(options),
    useQueryClient: () => ({ invalidateQueries: jest.fn() }),
    useMutation: () => ({ isPending: false, mutate: jest.fn() }),
  };
});

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    codingPlans: {
      getSubscriptionDetail: {
        queryOptions: mockGetSubscriptionDetailQueryOptions,
        queryKey: (input: unknown) => ['detail', input],
      },
      getBillingHistory: {
        queryOptions: mockGetBillingHistoryQueryOptions,
        queryKey: (input: unknown) => ['billing', input],
      },
      getUsage: {
        queryOptions: mockGetUsageQueryOptions,
        queryKey: (input: unknown) => ['usage', input],
      },
      listSubscriptions: { queryKey: () => ['list'] },
      cancel: { mutationOptions: () => ({}) },
    },
  }),
  useRawTRPCClient: () => ({
    codingPlans: {
      getBillingHistory: { query: mockFetchMoreBilling },
    },
  }),
}));

jest.mock('@/components/subscriptions/useCursorPagination', () => ({
  useCursorPagination: (options: CursorPaginationOptions) => {
    mockCursorPaginationOptions = options;
    return { entries: [], hasMore: false, isLoadingMore: false, loadMore: jest.fn() };
  },
}));

jest.mock('@/components/ui/button', () => ({
  Button: (props: { children?: React.ReactNode; onClick?: () => void }) => {
    const label = typeof props.children === 'string' ? props.children : '';
    mockButtons.push({ label, onClick: props.onClick });
    return null;
  },
}));

jest.mock('@/components/ui/alert-dialog', () => ({
  AlertDialog: () => null,
  AlertDialogAction: () => null,
  AlertDialogCancel: () => null,
  AlertDialogContent: () => null,
  AlertDialogDescription: () => null,
  AlertDialogFooter: () => null,
  AlertDialogHeader: () => null,
  AlertDialogTitle: () => null,
}));

jest.mock('@/components/subscriptions/BillingHistoryTable', () => ({
  BillingHistoryTable: () => null,
}));

jest.mock('@/components/subscriptions/DetailPageHeader', () => ({
  DetailPageHeader: () => null,
}));

jest.mock('@/components/subscriptions/DetailRow', () => ({
  DetailRow: ({ label, value }: { label?: React.ReactNode; value?: React.ReactNode }) =>
    React.createElement('div', null, `${String(label)}: ${String(value)}`),
}));

jest.mock('@/components/subscriptions/coding-plans/CodingPlanProviderIcon', () => ({
  CodingPlanProviderIcon: () => null,
}));

jest.mock('@/components/subscriptions/coding-plans/CodingPlanUsage', () => ({
  CodingPlanUsage: (props: { subscriptionId: string; variant: string; query?: unknown }) => {
    mockUsageProps.push(props);
    return null;
  },
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

const subscriptionData = {
  id: 'sub-1',
  planId: 'minimax-coding-plan',
  planName: 'MiniMax Coding Plan',
  providerName: 'MiniMax',
  providerId: 'minimax',
  routeLabel: 'MiniMax via Kilo Gateway',
  features: [],
  canQueryUsage: false,
  hasInstalledByokKey: false,
  status: 'active',
  billingPeriodDays: 30,
  currentPeriodStart: '2026-01-01T00:00:00.000Z',
  currentPeriodEnd: '2026-02-01T00:00:00.000Z',
  creditRenewalAt: '2026-02-01T00:00:00.000Z',
  cancelAtPeriodEnd: false,
  paymentGraceExpiresAt: null,
  canceledAt: null,
  cancellationReason: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  costKiloCredits: 10,
};

const usageData = {
  schemaVersion: 1,
  fetchedAt: '2026-01-02T00:00:00.000Z',
  subscription: {
    id: 'sub-1',
    planId: 'minimax-coding-plan',
    planName: 'MiniMax Coding Plan',
    providerId: 'minimax',
    providerName: 'MiniMax',
    windows: [
      {
        id: 'five_hour',
        remainingPercent: 75,
        resetsAt: '2026-01-02T05:00:00.000Z',
        period: { unit: 'hour', value: 5 },
      },
    ],
  },
};

const t = initTRPC.create();
const testRouter = t.router({
  codingPlans: t.router({
    getSubscriptionDetail: t.procedure
      .input(z.object({ subscriptionId: z.string() }))
      .query(() => subscriptionData),
    getBillingHistory: t.procedure
      .input(z.object({ subscriptionId: z.string(), cursor: z.string().optional() }))
      .query(() => ({ entries: [], cursor: null, hasMore: false })),
    getUsage: t.procedure.input(z.object({ subscriptionId: z.string() })).query(() => usageData),
  }),
});

function makeLazyQuery(overrides: Partial<QueryState> = {}): QueryState {
  return {
    data: undefined,
    isLoading: true,
    isError: false,
    isSuccess: false,
    refetch: jest.fn(),
    ...overrides,
  };
}

function makeLoadedSubscription(overrides: Partial<QueryState> = {}): QueryState {
  return {
    data: subscriptionData,
    isLoading: false,
    isError: false,
    isSuccess: true,
    refetch: jest.fn(),
    ...overrides,
  };
}

describe('CodingPlanDetail billing history startup', () => {
  let detailState: QueryState;
  let billingState: QueryState;
  let usageState: QueryState;

  beforeEach(() => {
    mockUseQuery.mockReset();
    mockGetSubscriptionDetailQueryOptions.mockClear();
    mockGetBillingHistoryQueryOptions.mockClear();
    mockGetUsageQueryOptions.mockClear();
    mockFetchMoreBilling.mockClear();
    mockButtons.length = 0;
    mockUsageProps.length = 0;
    mockCursorPaginationOptions = undefined;

    detailState = makeLazyQuery();
    billingState = makeLazyQuery();
    usageState = makeLazyQuery();

    mockUseQuery.mockImplementation((options: QueryOptions) => {
      if (options.queryKey[0] === 'detail') return detailState;
      if (options.queryKey[0] === 'billing') return billingState;
      if (options.queryKey[0] === 'usage') return usageState;
      throw new Error(`Unexpected query: ${String(options.queryKey[0])}`);
    });
  });

  function render() {
    return renderToStaticMarkup(React.createElement(CodingPlanDetail, { subscriptionId: 'sub-1' }));
  }

  function capturedQueryOptions(name: 'detail' | 'billing' | 'usage'): QueryOptions {
    const call = mockUseQuery.mock.calls.find(([options]) => options.queryKey[0] === name);
    if (!call) throw new Error(`Missing ${name} query call`);
    return call[0];
  }

  test('starts billing history and usage concurrently with subscription detail on mount', () => {
    render();

    expect(mockGetSubscriptionDetailQueryOptions).toHaveBeenCalledWith({ subscriptionId: 'sub-1' });
    expect(mockGetBillingHistoryQueryOptions).toHaveBeenCalledWith({ subscriptionId: 'sub-1' });
    expect(mockGetUsageQueryOptions).toHaveBeenCalledWith({ subscriptionId: 'sub-1' });
    expect(capturedQueryOptions('detail').enabled).toBeUndefined();
    expect(capturedQueryOptions('billing').enabled).toBeUndefined();
    expect(capturedQueryOptions('usage').enabled).not.toBe(false);
  });

  test('completes initial subscription detail, billing history, and usage in one HTTP batch round trip', async () => {
    render();

    const detailOptions = capturedQueryOptions('detail');
    const billingOptions = capturedQueryOptions('billing');
    const usageOptions = capturedQueryOptions('usage');
    const requests: string[] = [];
    const client = createTRPCClient({
      links: [
        httpBatchLink({
          url: 'https://example.test/api/trpc',
          fetch: async (input, init) => {
            requests.push(String(input));
            return fetchRequestHandler({
              endpoint: '/api/trpc',
              req: new Request(input, init),
              router: testRouter,
              createContext: () => ({}),
            });
          },
        }),
      ],
    }) as unknown as {
      codingPlans: {
        getSubscriptionDetail: { query: (input: { subscriptionId: string }) => Promise<unknown> };
        getBillingHistory: { query: (input: { subscriptionId: string }) => Promise<unknown> };
        getUsage: { query: (input: { subscriptionId: string }) => Promise<unknown> };
      };
    };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const fetchDetail = () =>
      queryClient.fetchQuery({
        queryKey: detailOptions.queryKey,
        queryFn: () => client.codingPlans.getSubscriptionDetail.query({ subscriptionId: 'sub-1' }),
      });
    const fetchBilling = () =>
      queryClient.fetchQuery({
        queryKey: billingOptions.queryKey,
        queryFn: () => client.codingPlans.getBillingHistory.query({ subscriptionId: 'sub-1' }),
      });
    const fetchUsage = () =>
      queryClient.fetchQuery({
        queryKey: usageOptions.queryKey,
        queryFn: () => client.codingPlans.getUsage.query({ subscriptionId: 'sub-1' }),
      });

    const startedAtMount = [
      ...(detailOptions.enabled === false ? [] : [fetchDetail()]),
      ...(billingOptions.enabled === false ? [] : [fetchBilling()]),
      ...(usageOptions.enabled === false ? [] : [fetchUsage()]),
    ];
    await Promise.all(startedAtMount);
    if (billingOptions.enabled === false) {
      await fetchBilling();
    }
    if (usageOptions.enabled === false) {
      await fetchUsage();
    }

    expect(requests).toHaveLength(1);
    expect(queryClient.getQueryData(detailOptions.queryKey)).toEqual(subscriptionData);
    expect(queryClient.getQueryData(billingOptions.queryKey)).toEqual({
      entries: [],
      cursor: null,
      hasMore: false,
    });
    expect(queryClient.getQueryData(usageOptions.queryKey)).toEqual(usageData);
  });

  test('disables the usage query after detail reports canQueryUsage false', () => {
    render();
    expect(capturedQueryOptions('usage').enabled).not.toBe(false);

    detailState = makeLoadedSubscription({
      data: { ...subscriptionData, canQueryUsage: false },
    });
    usageState = makeLoadedSubscription();
    mockUseQuery.mockClear();
    mockUsageProps.length = 0;
    render();

    expect(capturedQueryOptions('usage').enabled).toBe(false);
    expect(mockUsageProps).toHaveLength(0);
  });

  test('retries transient usage failures at most once and never retries ineligible or non-retryable failures', () => {
    detailState = makeLoadedSubscription({
      data: { ...subscriptionData, canQueryUsage: true },
    });
    usageState = makeLoadedSubscription();
    render();

    const retry = capturedQueryOptions('usage').retry;
    expect(retry).toBeDefined();
    expect(retry?.(0, { data: { code: 'PRECONDITION_FAILED' } })).toBe(false);
    expect(retry?.(0, { shape: { data: { code: 'NOT_FOUND' } } })).toBe(false);
    expect(retry?.(0, { data: { code: 'BAD_REQUEST' } })).toBe(false);
    expect(retry?.(0, { data: { code: 'INTERNAL_SERVER_ERROR' } })).toBe(true);
    expect(retry?.(1, { data: { code: 'INTERNAL_SERVER_ERROR' } })).toBe(false);
  });

  test('passes the shared usage query to CodingPlanUsage when usage is eligible', () => {
    detailState = makeLoadedSubscription({
      data: { ...subscriptionData, canQueryUsage: true },
    });
    usageState = makeLoadedSubscription({ data: usageData });
    mockUsageProps.length = 0;

    render();

    expect(mockUsageProps).toHaveLength(1);
    expect(mockUsageProps[0]?.subscriptionId).toBe('sub-1');
    expect(mockUsageProps[0]?.variant).toBe('full');
    expect(mockUsageProps[0]?.query).toBe(usageState);
  });

  test('detail retry refetches usage only for retryable usage errors', () => {
    const makeDetailError = () =>
      makeLazyQuery({
        isLoading: false,
        isError: true,
        error: new Error('detail failed'),
      });
    const makeHealthyBilling = () =>
      makeLoadedSubscription({
        data: { entries: [], cursor: null, hasMore: false },
      });
    const clickDetailRetry = (usage: QueryState) => {
      detailState = makeDetailError();
      billingState = makeHealthyBilling();
      usageState = usage;
      mockButtons.length = 0;
      render();
      mockButtons.find(button => button.label === 'Retry')?.onClick?.();
      return { detail: detailState, billing: billingState, usage };
    };

    const precondition = clickDetailRetry(
      makeLazyQuery({
        isLoading: false,
        isError: true,
        error: { data: { code: 'PRECONDITION_FAILED' } },
      })
    );
    expect(precondition.detail.refetch).toHaveBeenCalledTimes(1);
    expect(precondition.billing.refetch).not.toHaveBeenCalled();
    expect(precondition.usage.refetch).not.toHaveBeenCalled();

    const notFound = clickDetailRetry(
      makeLazyQuery({
        isLoading: false,
        isError: true,
        error: { shape: { data: { code: 'NOT_FOUND' } } },
      })
    );
    expect(notFound.detail.refetch).toHaveBeenCalledTimes(1);
    expect(notFound.usage.refetch).not.toHaveBeenCalled();

    const transient = clickDetailRetry(
      makeLazyQuery({
        isLoading: false,
        isError: true,
        error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
      })
    );
    expect(transient.detail.refetch).toHaveBeenCalledTimes(1);
    expect(transient.usage.refetch).toHaveBeenCalledTimes(1);

    const healthy = clickDetailRetry(
      makeLoadedSubscription({ data: { subscription: { windows: [] } } })
    );
    expect(healthy.detail.refetch).toHaveBeenCalledTimes(1);
    expect(healthy.usage.refetch).not.toHaveBeenCalled();
  });

  test('renders detail while billing history loads or errors and retries billing independently', () => {
    detailState = makeLoadedSubscription();
    billingState = makeLazyQuery({ isLoading: true });

    let html = render();

    expect(html).toContain('MiniMax');
    expect(html).toContain('Loading billing history');

    billingState = makeLazyQuery({ isLoading: false, isError: true, error: new Error('failed') });
    mockButtons.length = 0;
    html = render();

    expect(html).toContain('MiniMax');
    expect(html).toContain('Unable to load billing history.');
    const retry = mockButtons.find(button => button.label === 'Retry');
    expect(retry?.onClick).toBeDefined();
    retry?.onClick?.();

    expect(billingState.refetch).toHaveBeenCalledTimes(1);
    expect(detailState.refetch).not.toHaveBeenCalled();
  });

  test('retries billing history with detail after a transient detail failure', () => {
    detailState = makeLazyQuery({
      isLoading: false,
      isError: true,
      error: new Error('detail failed'),
    });
    billingState = makeLazyQuery({
      isLoading: false,
      isError: true,
      error: new Error('billing failed'),
    });

    render();
    const retry = mockButtons.find(button => button.label === 'Retry');
    expect(retry?.onClick).toBeDefined();
    retry?.onClick?.();

    expect(detailState.refetch).toHaveBeenCalledTimes(1);
    expect(billingState.refetch).toHaveBeenCalledTimes(1);
  });

  test('does not refetch healthy billing history when retrying detail failure', () => {
    detailState = makeLazyQuery({
      isLoading: false,
      isError: true,
      error: new Error('detail failed'),
    });
    billingState = makeLazyQuery({
      data: { entries: [], cursor: null, hasMore: false },
      isLoading: false,
      isError: false,
      isSuccess: true,
    });

    render();
    const retry = mockButtons.find(button => button.label === 'Retry');
    expect(retry?.onClick).toBeDefined();
    retry?.onClick?.();

    expect(detailState.refetch).toHaveBeenCalledTimes(1);
    expect(billingState.refetch).not.toHaveBeenCalled();
  });

  test('passes initial billing data, reset key, and cursor fetchMore to pagination', async () => {
    const billingPage = { entries: [], cursor: 'cursor-1', hasMore: true };
    detailState = makeLoadedSubscription();
    billingState = makeLoadedSubscription({ data: billingPage });

    render();

    expect(mockCursorPaginationOptions).toMatchObject({
      initialData: billingPage,
      resetKey: 'sub-1',
    });
    await mockCursorPaginationOptions?.fetchMore('cursor-1');
    expect(mockFetchMoreBilling).toHaveBeenCalledWith({
      subscriptionId: 'sub-1',
      cursor: 'cursor-1',
    });
  });
});

describe('CodingPlanDetail status alert', () => {
  let detailState: QueryState;
  let billingState: QueryState;
  let usageState: QueryState;

  beforeEach(() => {
    mockUseQuery.mockReset();
    detailState = makeLazyQuery();
    billingState = makeLoadedSubscription({
      data: { entries: [], cursor: null, hasMore: false },
    });
    usageState = makeLazyQuery();

    mockUseQuery.mockImplementation((options: QueryOptions) => {
      if (options.queryKey[0] === 'detail') return detailState;
      if (options.queryKey[0] === 'billing') return billingState;
      if (options.queryKey[0] === 'usage') return usageState;
      throw new Error(`Unexpected query: ${String(options.queryKey[0])}`);
    });
  });

  function renderWithSubscription(overrides: Record<string, unknown>): string {
    detailState = makeLoadedSubscription({ data: { ...subscriptionData, ...overrides } });
    return renderToStaticMarkup(React.createElement(CodingPlanDetail, { subscriptionId: 'sub-1' }));
  }

  test('shows scheduled cancellation copy for an active plan cancelling at period end', () => {
    const html = renderWithSubscription({
      status: 'active',
      cancelAtPeriodEnd: true,
    });

    expect(html).toContain('remains active through');
  });

  test('shows past-due copy instead of scheduled cancellation copy when status is past_due', () => {
    const html = renderWithSubscription({
      status: 'past_due',
      cancelAtPeriodEnd: true,
      paymentGraceExpiresAt: '2026-02-05T00:00:00.000Z',
    });

    expect(html).toContain('Renewal requires Kilo Credits');
    expect(html).not.toContain('remains active through');
  });

  test('shows canceled copy instead of scheduled cancellation copy when status is canceled', () => {
    const html = renderWithSubscription({
      status: 'canceled',
      cancelAtPeriodEnd: true,
      canceledAt: '2026-02-03T00:00:00.000Z',
    });

    expect(html).toContain('ended on');
    expect(html).not.toContain('remains active through');
  });
});
