import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { UseQueryResult } from '@tanstack/react-query';
import { CodeReviewAnalyticsPanel } from './CodeReviewAnalyticsPanel';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type AnalyticsInput = {
  organizationId: string;
  platform: 'github' | 'gitlab';
  periodDays: 7 | 30;
  repository?: string;
};

type AnalyticsVariables = {
  organizationId: string;
  platform: 'github' | 'gitlab';
  enabled: boolean;
};

type QueryFilter = {
  queryKey?: readonly unknown[];
  predicate?: (query: { queryKey: readonly unknown[] }) => boolean;
};

type CacheEntry = {
  queryKey: readonly unknown[];
  data: { settings: { enabled: boolean; canManage: boolean }; [key: string]: unknown };
};

const ORG_A = '00000000-0000-4000-8000-000000000001';
const ORG_B = '00000000-0000-4000-8000-000000000002';

const mockCache = new Map<string, CacheEntry>();
const mockInvalidatedFilters: QueryFilter[] = [];
let mockMutationOnSuccess:
  | ((result: { enabled: boolean }, variables: AnalyticsVariables) => void)
  | undefined;

const mockDashboard = {
  settings: { enabled: true, canManage: true },
  coverage: {
    enrolledCompletedReviews: 0,
    captured: 0,
    missing: 0,
    invalid: 0,
    omitted: 0,
    capturePercentage: null,
  },
  repositoryOptions: [],
};

function mockPartialMatch(partial: unknown, full: unknown): boolean {
  if (Array.isArray(partial)) {
    if (!Array.isArray(full) || full.length < partial.length) return false;
    return partial.every((item, index) => mockPartialMatch(item, full[index]));
  }
  if (partial && typeof partial === 'object') {
    if (!full || typeof full !== 'object' || Array.isArray(full)) return false;
    const fullRecord = full as Record<string, unknown>;
    return Object.entries(partial as Record<string, unknown>).every(([key, value]) =>
      mockPartialMatch(value, fullRecord[key])
    );
  }
  return partial === full;
}

function mockMatchesFilter(entry: CacheEntry, filter: QueryFilter): boolean {
  if (filter.queryKey && !mockPartialMatch(filter.queryKey, entry.queryKey)) {
    return false;
  }
  if (filter.predicate && !filter.predicate({ queryKey: entry.queryKey })) {
    return false;
  }
  return true;
}

function mockQueryKey(input: AnalyticsInput) {
  return [['codeReviews', 'analytics', 'getDashboard'], { input, type: 'query' }];
}

function mockSeed(input: AnalyticsInput, enabled: boolean) {
  const queryKey = mockQueryKey(input);
  mockCache.set(JSON.stringify(queryKey), {
    queryKey,
    data: {
      settings: { enabled, canManage: true },
      coverage: mockDashboard.coverage,
      repositoryOptions: [],
    },
  });
}

function mockEnabled(input: AnalyticsInput) {
  const entry = mockCache.get(JSON.stringify(mockQueryKey(input)));
  if (!entry) throw new Error('Expected a seeded analytics cache entry');
  return entry.data.settings.enabled;
}

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

jest.mock('@/components/usage-analytics/MetricCard', () => ({
  MetricCard: () => null,
}));

jest.mock('@tanstack/react-query', () => ({
  keepPreviousData: Symbol('keepPreviousData'),
  useQuery: jest.fn((): Partial<UseQueryResult> => ({
    data: mockDashboard,
    isPending: false,
    isFetching: false,
    isError: false,
    isPlaceholderData: false,
    error: null,
    refetch: jest.fn(),
  })),
  useMutation: jest.fn((options: { onSuccess?: typeof mockMutationOnSuccess }) => {
    mockMutationOnSuccess = options.onSuccess;
    return { isPending: false, mutate: jest.fn() };
  }),
  useQueryClient: jest.fn(() => ({
    setQueriesData: (
      filter: QueryFilter,
      updater: (previous: CacheEntry['data'] | undefined) => CacheEntry['data'] | undefined
    ) => {
      for (const entry of [...mockCache.values()]) {
        if (!mockMatchesFilter(entry, filter)) continue;
        const next = updater(entry.data);
        if (next === undefined) continue;
        mockCache.set(JSON.stringify(entry.queryKey), { ...entry, data: next });
      }
    },
    invalidateQueries: (filter: QueryFilter) => {
      mockInvalidatedFilters.push(filter);
      return Promise.resolve();
    },
  })),
}));

jest.mock('@/lib/trpc/utils', () => {
  const path = ['codeReviews', 'analytics', 'getDashboard'];
  const getDashboard = {
    queryKey: (input: unknown) => [path, { input, type: 'query' }],
    queryOptions: (input: unknown, options?: unknown) => ({
      queryKey: getDashboard.queryKey(input),
      queryFn: async () => ({}),
      ...(options as object),
    }),
    pathFilter: () => ({ queryKey: [path] }),
  };
  return {
    useTRPC: () => ({
      codeReviews: {
        analytics: {
          getDashboard,
          setEnabled: {
            mutationOptions: (options: unknown) => options,
          },
        },
      },
    }),
  };
});

function renderPanel(organizationId = ORG_A, platform: 'github' | 'gitlab' = 'github') {
  return renderToStaticMarkup(
    React.createElement(CodeReviewAnalyticsPanel, { organizationId, platform })
  );
}

describe('CodeReviewAnalyticsPanel analytics enabled cache scope', () => {
  beforeEach(() => {
    mockCache.clear();
    mockInvalidatedFilters.length = 0;
    mockMutationOnSuccess = undefined;
  });

  it('updates every cached filter view for the mutated organization and platform', () => {
    const sevenDays: AnalyticsInput = {
      organizationId: ORG_A,
      platform: 'github',
      periodDays: 7,
    };
    const sevenDaysRepository: AnalyticsInput = { ...sevenDays, repository: 'repo-a' };
    const thirtyDays: AnalyticsInput = {
      organizationId: ORG_A,
      platform: 'github',
      periodDays: 30,
    };
    mockSeed(sevenDays, true);
    mockSeed(sevenDaysRepository, true);
    mockSeed(thirtyDays, true);

    renderPanel();
    mockMutationOnSuccess?.(
      { enabled: false },
      { organizationId: ORG_A, platform: 'github', enabled: false }
    );

    expect(mockEnabled(sevenDays)).toBe(false);
    expect(mockEnabled(sevenDaysRepository)).toBe(false);
    expect(mockEnabled(thirtyDays)).toBe(false);
    expect(mockInvalidatedFilters).toHaveLength(1);

    const filter = mockInvalidatedFilters[0];
    expect(filter).toBeDefined();
    expect(
      mockMatchesFilter(
        {
          queryKey: mockQueryKey(sevenDays),
          data: { settings: { enabled: false, canManage: true } },
        },
        filter!
      )
    ).toBe(true);
  });

  it('does not update or invalidate sibling organizations or the other platform', () => {
    const target: AnalyticsInput = { organizationId: ORG_A, platform: 'github', periodDays: 7 };
    const otherPlatform: AnalyticsInput = {
      organizationId: ORG_A,
      platform: 'gitlab',
      periodDays: 7,
    };
    const otherOrganization: AnalyticsInput = {
      organizationId: ORG_B,
      platform: 'github',
      periodDays: 7,
    };
    mockSeed(target, true);
    mockSeed(otherPlatform, true);
    mockSeed(otherOrganization, true);

    renderPanel();
    mockMutationOnSuccess?.(
      { enabled: false },
      { organizationId: ORG_A, platform: 'github', enabled: false }
    );

    expect(mockEnabled(target)).toBe(false);
    expect(mockEnabled(otherPlatform)).toBe(true);
    expect(mockEnabled(otherOrganization)).toBe(true);
    const filter = mockInvalidatedFilters[0];
    expect(filter).toBeDefined();
    expect(
      mockMatchesFilter(
        {
          queryKey: mockQueryKey(otherPlatform),
          data: { settings: { enabled: true, canManage: true } },
        },
        filter!
      )
    ).toBe(false);
    expect(
      mockMatchesFilter(
        {
          queryKey: mockQueryKey(otherOrganization),
          data: { settings: { enabled: true, canManage: true } },
        },
        filter!
      )
    ).toBe(false);
  });

  it('derives cache scope from mutation variables instead of the rendered query filters', () => {
    const renderedKey: AnalyticsInput = {
      organizationId: ORG_A,
      platform: 'github',
      periodDays: 30,
    };
    const siblingKey: AnalyticsInput = { organizationId: ORG_A, platform: 'github', periodDays: 7 };
    const otherPlatformKey: AnalyticsInput = {
      organizationId: ORG_A,
      platform: 'gitlab',
      periodDays: 30,
    };
    const mutatedKey: AnalyticsInput = {
      organizationId: ORG_B,
      platform: 'github',
      periodDays: 30,
    };
    mockSeed(renderedKey, true);
    mockSeed(siblingKey, true);
    mockSeed(otherPlatformKey, true);
    mockSeed(mutatedKey, true);

    renderPanel(ORG_A, 'github');
    mockMutationOnSuccess?.(
      { enabled: false },
      { organizationId: ORG_B, platform: 'github', enabled: false }
    );

    expect(mockEnabled(renderedKey)).toBe(true);
    expect(mockEnabled(siblingKey)).toBe(true);
    expect(mockEnabled(otherPlatformKey)).toBe(true);
    expect(mockEnabled(mutatedKey)).toBe(false);
  });
});
