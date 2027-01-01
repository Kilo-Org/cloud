import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CodingPlansGroup } from './CodingPlansGroup';

Object.assign(globalThis, { React });

type QueryOptions = {
  queryKey: unknown[];
  enabled?: boolean;
};

type QueryState = {
  data: unknown;
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  error?: Error | null;
  refetch?: jest.Mock;
};

let queryStates: Record<string, QueryState> = {};
const mockUseQuery = jest.fn((options: QueryOptions): QueryState => {
  const state = queryStates[String(options.queryKey[0])];
  return (
    state ?? {
      data: undefined,
      isLoading: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: jest.fn(),
    }
  );
});

const mockListSubscriptionsOptions = jest.fn((input?: unknown) => ({
  queryKey: ['listSubscriptions', input],
}));
const mockCatalogOptions = jest.fn((input?: unknown) => ({ queryKey: ['catalog', input] }));
const mockByokListOptions = jest.fn((input?: unknown) => ({ queryKey: ['byokList', input] }));
const mockGetUsageOptions = jest.fn((input: unknown) => ({ queryKey: ['getUsage', input] }));
const mockGetUsageBatchOptions = jest.fn((input: unknown) => ({
  queryKey: ['getUsageBatch', input],
}));

jest.mock('@tanstack/react-query', () => {
  const actual = jest.requireActual('@tanstack/react-query');
  return {
    ...actual,
    useQuery: (options: QueryOptions) => mockUseQuery(options),
    useQueryClient: () => ({ invalidateQueries: jest.fn() }),
    useMutation: () => ({ isPending: false, mutate: jest.fn(), variables: undefined }),
  };
});

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    codingPlans: {
      listSubscriptions: {
        queryOptions: mockListSubscriptionsOptions,
        queryKey: () => ['listSubscriptions'],
      },
      catalog: { queryOptions: mockCatalogOptions, queryKey: () => ['catalog'] },
      subscribe: { mutationOptions: () => ({}) },
      requestAvailabilityNotification: { mutationOptions: () => ({}) },
      getUsage: {
        queryOptions: mockGetUsageOptions,
        queryKey: (input: unknown) => ['getUsage', input],
      },
      getUsageBatch: {
        queryOptions: mockGetUsageBatchOptions,
        queryKey: (input: unknown) => ['getUsageBatch', input],
      },
    },
    byok: {
      list: { queryOptions: mockByokListOptions, queryKey: () => ['byokList'] },
    },
  }),
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('a', null, children),
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

jest.mock('@/components/subscriptions/SubscriptionGroup', () => ({
  SubscriptionGroup: ({
    children,
    isLoading,
    isError,
  }: {
    children?: React.ReactNode;
    isLoading?: boolean;
    isError?: boolean;
  }) => {
    if (isLoading) return React.createElement('div', { 'data-group-loading': 'true' });
    if (isError) return React.createElement('div', { 'data-group-error': 'true' });
    return React.createElement('div', null, children);
  },
}));

jest.mock('@/components/subscriptions/SubscriptionCard', () => ({
  SubscriptionCard: ({
    title,
    supplementalContent,
  }: {
    title?: React.ReactNode;
    supplementalContent?: React.ReactNode;
  }) => React.createElement('article', null, title, supplementalContent),
}));

jest.mock('@/components/subscriptions/AvailableProductCard', () => ({
  AvailableProductCard: () => null,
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

jest.mock('@/components/ui/card', () => ({
  Card: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  CardContent: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  CardDescription: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  CardHeader: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  CardTitle: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

jest.mock('@/components/ui/progress', () => ({
  Progress: ({ value }: { value?: number }) =>
    React.createElement('div', { 'data-progress': value }),
}));

jest.mock('@/components/ui/skeleton', () => ({
  Skeleton: () => React.createElement('div'),
}));

jest.mock('@/components/ui/alert', () => ({
  Alert: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  AlertDescription: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('button', null, children),
}));

const SUBSCRIPTION_ID_1 = '00000000-0000-4000-8000-000000000002';
const SUBSCRIPTION_ID_2 = '00000000-0000-4000-8000-000000000003';
const SUBSCRIPTION_ID_3 = '00000000-0000-4000-8000-000000000004';

function makeSubscription(id: string, canQueryUsage = true) {
  return {
    id,
    planId: 'minimax-token-plan-plus',
    planName: 'MiniMax Plus',
    providerName: 'MiniMax',
    providerId: 'minimax',
    routeLabel: 'MiniMax via Kilo Gateway',
    features: [],
    canQueryUsage,
    hasInstalledByokKey: false,
    status: 'active',
    billingPeriodDays: 30,
    currentPeriodStart: '2026-01-01T00:00:00.000Z',
    currentPeriodEnd: '2026-01-31T00:00:00.000Z',
    creditRenewalAt: '2026-01-31T00:00:00.000Z',
    cancelAtPeriodEnd: false,
    paymentGraceExpiresAt: null,
    canceledAt: null,
    cancellationReason: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    costKiloCredits: 20,
  };
}

function makeUsageData(id: string) {
  return {
    schemaVersion: 1,
    fetchedAt: '2026-01-01T00:00:00.000Z',
    subscription: {
      id,
      planId: 'minimax-token-plan-plus',
      planName: 'MiniMax Plus',
      providerId: 'minimax',
      providerName: 'MiniMax',
      windows: [
        {
          id: 'five_hour',
          remainingPercent: 42,
          resetsAt: '2026-01-01T01:00:00.000Z',
          period: { unit: 'hour', value: 5 },
        },
      ],
    },
  };
}

function loadedState(data: unknown): QueryState {
  return {
    data,
    isLoading: false,
    isError: false,
    isFetching: false,
    error: null,
    refetch: jest.fn(),
  };
}

function baseQueryStates(subscriptions: ReturnType<typeof makeSubscription>[]) {
  return {
    listSubscriptions: loadedState(subscriptions),
    catalog: loadedState([]),
    byokList: loadedState([]),
  };
}

describe('CodingPlansGroup usage batching', () => {
  beforeEach(() => {
    mockUseQuery.mockClear();
    mockListSubscriptionsOptions.mockClear();
    mockCatalogOptions.mockClear();
    mockByokListOptions.mockClear();
    mockGetUsageOptions.mockClear();
    mockGetUsageBatchOptions.mockClear();
    queryStates = {};
  });

  test('disables the batch query when no visible subscription is usage-eligible', () => {
    queryStates = baseQueryStates([makeSubscription(SUBSCRIPTION_ID_1, false)]);

    const html = renderToStaticMarkup(React.createElement(CodingPlansGroup));

    expect(mockGetUsageBatchOptions).toHaveBeenCalledWith({ subscriptionIds: [] });
    expect(mockGetUsageOptions).not.toHaveBeenCalled();
    const batchQuery = mockUseQuery.mock.calls.find(
      ([options]) => options.queryKey[0] === 'getUsageBatch'
    );
    expect(batchQuery?.[0].enabled).toBe(false);
    expect(html).toContain('MiniMax MiniMax Plus');
  });

  test('issues one sorted batch query with zero per-subscription usage queries while loading', () => {
    queryStates = {
      ...baseQueryStates([
        makeSubscription(SUBSCRIPTION_ID_2),
        makeSubscription(SUBSCRIPTION_ID_1),
        makeSubscription(SUBSCRIPTION_ID_3, false),
      ]),
      getUsageBatch: {
        data: undefined,
        isLoading: true,
        isError: false,
        isFetching: true,
        error: null,
        refetch: jest.fn(),
      },
    };

    const html = renderToStaticMarkup(React.createElement(CodingPlansGroup));

    expect(mockGetUsageBatchOptions).toHaveBeenCalledTimes(1);
    expect(mockGetUsageBatchOptions).toHaveBeenCalledWith({
      subscriptionIds: [SUBSCRIPTION_ID_1, SUBSCRIPTION_ID_2],
    });
    expect(mockGetUsageOptions).not.toHaveBeenCalled();
    const usageQueries = mockUseQuery.mock.calls.filter(([options]) =>
      ['getUsage', 'getUsageBatch'].includes(String(options.queryKey[0]))
    );
    expect(usageQueries).toHaveLength(1);
    expect(usageQueries[0][0].enabled).toBe(true);
    // The group itself is not blocked on the usage batch: subscription cards still render.
    expect(html).toContain('MiniMax MiniMax Plus');
    expect(html.match(/Loading current quota/g)).toHaveLength(2);
  });

  test('renders quota windows on successful entries and fallback text on failed or missing entries', () => {
    queryStates = {
      ...baseQueryStates([
        makeSubscription(SUBSCRIPTION_ID_1),
        makeSubscription(SUBSCRIPTION_ID_2),
        makeSubscription(SUBSCRIPTION_ID_3),
      ]),
      getUsageBatch: loadedState({
        [SUBSCRIPTION_ID_1]: { ok: true, data: makeUsageData(SUBSCRIPTION_ID_1) },
        [SUBSCRIPTION_ID_2]: { ok: false, error: 'BAD_GATEWAY' },
      }),
    };

    const html = renderToStaticMarkup(React.createElement(CodingPlansGroup));

    expect(mockGetUsageOptions).not.toHaveBeenCalled();
    expect(mockGetUsageBatchOptions).toHaveBeenCalledTimes(1);
    expect(html).toContain('5-hour window');
    expect(html).toContain('42%');
    expect(html.match(/Current quota unavailable\./g)).toHaveLength(2);
  });

  test('renders the compact fallback when the batch query fails', () => {
    queryStates = {
      ...baseQueryStates([
        makeSubscription(SUBSCRIPTION_ID_1),
        makeSubscription(SUBSCRIPTION_ID_2),
      ]),
      getUsageBatch: {
        data: undefined,
        isLoading: false,
        isError: true,
        isFetching: false,
        error: new Error('failed'),
        refetch: jest.fn(),
      },
    };

    const html = renderToStaticMarkup(React.createElement(CodingPlansGroup));

    expect(html.match(/Current quota unavailable\./g)).toHaveLength(2);
    expect(html).not.toContain('5-hour window');
  });
});
