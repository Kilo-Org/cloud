import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';

const mockAuthorizeAndPlan = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockQueryUsage =
  jest.fn<(params: { queryLabel: string }) => Promise<Record<string, unknown>[]>>();
const mockEnsureOrganizationAccess = jest.fn<(...args: unknown[]) => Promise<string>>();

jest.mock('@/lib/usage-analytics/read', () => ({
  alongsideAccess: async (access: Promise<void>, lookup: unknown) => {
    await access;
    return lookup;
  },
  authorizeAndPlan: (...args: unknown[]) => mockAuthorizeAndPlan(...args),
  isSalesDemoScope: async () => false,
  queryUsage: (params: { queryLabel: string }) => mockQueryUsage(params),
  readableCoverage: async () => ({
    coverage: { startDate: '2026-01-01T00:00:00.000Z', endDate: '2026-12-31T00:00:00.000Z' },
    builtEnd: '2026-12-31T00:00:00.000Z',
  }),
  scopeExistedBefore: async () => false,
  scopeOrganizationIds: (scope: { organizationId?: string; organizationIds?: string[] }) => {
    if (scope.organizationIds && scope.organizationIds.length > 0) return scope.organizationIds;
    return scope.organizationId ? [scope.organizationId] : null;
  },
  stringValue: (value: unknown) => (typeof value === 'string' ? value : ''),
  toSafeNumber: (value: unknown) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  },
}));

jest.mock('@/lib/usage-analytics/query', () => ({
  dimensionColumn: (dimension: string) => `dim_${dimension}`,
  groupedUsageSql: () => ({}),
  liveUsageCoverage: () => ({
    startDate: '2026-01-01T00:00:00.000Z',
    endDate: '2026-01-01T01:00:00.000Z',
  }),
  measureSumsSql: () => ({}),
  metricSql: () => ({}),
  resolveBotNumericIds: async () => [],
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {}, readDb: {} }));

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  assertSignedOrganizationScope: jest.fn(),
  assertOrganizationsSso: jest.fn(),
  ensureOrganizationAccess: (...args: unknown[]) => mockEnsureOrganizationAccess(...args),
  ensureOrganizationsAccess: jest.fn(),
  getOrganizationsAccessRoles: jest.fn(),
}));

import type * as UsageAnalyticsRouterModule from './usage-analytics-router';
import { currentUsageReadScope } from '@/lib/usage-analytics/read-scope';

const { readDb } = jest.requireMock('@kilocode/web-shared/lib/drizzle') as {
  readDb: { select?: unknown };
};
const { usageAnalyticsRouter } = jest.requireActual<typeof UsageAnalyticsRouterModule>(
  './usage-analytics-router'
);

const createCaller = createCallerFactory(usageAnalyticsRouter);
const callerFor = () =>
  createCaller({ user: { id: 'user-1' } } as Parameters<typeof createCaller>[0]);

const PLAN = {
  mode: 'rollup',
  window: {
    start: '2026-11-10T00:00:00.000Z',
    end: '2026-11-11T00:00:00.000Z',
  },
  builtEnd: '2026-11-11T00:00:00.000Z',
};

const baseInput = {
  startDate: '2026-11-10T00:00:00.000Z',
  endDate: '2026-11-11T00:00:00.000Z',
  granularity: 'day' as const,
  costSource: 'cost' as const,
  metric: 'cost' as const,
  groupBy: [] as [],
};

function rowsFor(label: string): Record<string, unknown>[] {
  if (label === 'summary') {
    return [{ cost: 123, request_count: 2 }];
  }
  if (label.startsWith('timeseries')) {
    return [{ bucket: '2026-11-10T00:00:00.000Z', value: 7 }];
  }
  if (label.startsWith('breakdown_by_')) {
    const dimension = label.slice('breakdown_by_'.length);
    return [{ [`dim_${dimension}`]: `${dimension}-a`, value: 5 }];
  }
  if (label === 'benchmark_charges') return [];
  if (label.startsWith('table_')) {
    return [
      {
        bucket: '2026-11-10T00:00:00.000Z',
        cost: 9,
        request_count: 1,
        input_tokens: 2,
        output_tokens: 3,
        cache_write_tokens: 0,
        cache_hit_tokens: 0,
        error_count: 0,
      },
    ];
  }
  return [];
}

function defaultQueryUsage() {
  return async (params: { queryLabel: string }) => rowsFor(params.queryLabel);
}

function mockVisibleMember(user: { id: string; name: string; email: string }) {
  const builder = {
    from: jest.fn(),
    innerJoin: jest.fn(),
    where: jest.fn(),
    limit: jest.fn(async () => [user]),
  };
  builder.from.mockReturnValue(builder);
  builder.innerJoin.mockReturnValue(builder);
  builder.where.mockReturnValue(builder);
  (readDb as { select?: unknown }).select = jest.fn(() => builder);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockAuthorizeAndPlan.mockResolvedValue(PLAN);
  mockQueryUsage.mockImplementation(defaultQueryUsage());
  mockEnsureOrganizationAccess.mockReset();
});

describe('usageAnalytics.getDashboard', () => {
  test('authorizes once, plans once, and runs widgets with bounded concurrency', async () => {
    let active = 0;
    let maxActive = 0;
    const scopes: ReturnType<typeof currentUsageReadScope>[] = [];
    mockAuthorizeAndPlan.mockImplementation(async () => {
      scopes.push(currentUsageReadScope());
      return PLAN;
    });
    mockQueryUsage.mockImplementation(async (params: { queryLabel: string }) => {
      scopes.push(currentUsageReadScope());
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise(resolve => setTimeout(resolve, 10));
        return rowsFor(params.queryLabel);
      } finally {
        active -= 1;
      }
    });

    const result = await callerFor().getDashboard(baseInput);

    expect(mockAuthorizeAndPlan).toHaveBeenCalledTimes(1);
    expect(mockAuthorizeAndPlan.mock.calls[0]?.[2]).toBe('usageAnalytics.getDashboard');
    expect(mockQueryUsage).toHaveBeenCalledTimes(7);
    expect(scopes).toHaveLength(8);
    expect(scopes[0]).toBeDefined();
    expect(scopes.every(scope => scope === scopes[0])).toBe(true);
    expect(currentUsageReadScope()).toBeUndefined();
    expect(maxActive).toBeGreaterThanOrEqual(2);
    expect(maxActive).toBeLessThanOrEqual(3);
    expect(result.summary.data).toMatchObject({ costMicrodollars: 123, requestCount: 2 });
    expect(result.timeseries.data?.timeseries).toHaveLength(1);
    expect(result.featureBreakdown.data?.breakdown[0]).toMatchObject({
      key: 'feature-a',
      value: 5,
    });
    expect(result.table.data?.rows[0]).toMatchObject({ costMicrodollars: 9 });
    expect(result.userBreakdown).toEqual({ data: null, error: null });
    expect(result.users).toEqual([]);
  });

  test('isolates a per-widget failure so unaffected widgets still return data', async () => {
    const base = defaultQueryUsage();
    mockQueryUsage.mockImplementation(async (params: { queryLabel: string }) => {
      if (params.queryLabel === 'breakdown_by_feature') {
        throw new Error('feature rollup failed');
      }
      return base(params);
    });

    const result = await callerFor().getDashboard(baseInput);

    expect(result.featureBreakdown).toMatchObject({
      data: null,
      error: { code: 'INTERNAL_SERVER_ERROR', retryable: true },
    });
    expect(result.modelBreakdown.data?.breakdown[0]?.key).toBe('model-a');
    expect(result.summary.data).toMatchObject({ costMicrodollars: 123 });
  });

  test('fails fast on partial-history refusals from authorizeAndPlan', async () => {
    mockAuthorizeAndPlan.mockRejectedValue(
      new TRPCError({ code: 'PRECONDITION_FAILED', message: 'history starts later' })
    );

    await expect(callerFor().getDashboard(baseInput)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(mockQueryUsage).not.toHaveBeenCalled();
  });

  test('resolves referenced user labels inline for visible org members', async () => {
    const memberId = '00000000-0000-4000-8000-000000000099';
    const base = defaultQueryUsage();
    mockQueryUsage.mockImplementation(async (params: { queryLabel: string }) => {
      if (params.queryLabel === 'breakdown_by_user') {
        return [{ dim_user: memberId, value: 5 }];
      }
      return base(params);
    });
    mockVisibleMember({ id: memberId, name: 'Member', email: 'member@example.test' });
    mockEnsureOrganizationAccess.mockResolvedValue('billing_manager');

    const result = await callerFor().getDashboard({
      ...baseInput,
      organizationId: '00000000-0000-4000-8000-000000000001',
      viewAs: 'org-wide',
      includeUserBreakdown: true,
    });

    expect(result.featureBreakdown.error).toBeNull();
    expect(result.userBreakdown.data?.breakdown[0]).toMatchObject({
      key: memberId,
      label: 'member@example.test',
    });
    expect(result.users).toEqual([{ id: memberId, name: 'Member', email: 'member@example.test' }]);
  });

  test('resolves user breakdown labels only for own id when the caller is a member', async () => {
    const memberId = '00000000-0000-4000-8000-000000000099';
    const base = defaultQueryUsage();
    mockQueryUsage.mockImplementation(async (params: { queryLabel: string }) => {
      if (params.queryLabel === 'breakdown_by_user') {
        return [{ dim_user: memberId, value: 5 }];
      }
      return base(params);
    });
    mockVisibleMember({ id: memberId, name: 'Member', email: 'member@example.test' });
    mockEnsureOrganizationAccess.mockResolvedValue('member');

    const result = await callerFor().getBreakdown({
      ...baseInput,
      organizationId: '00000000-0000-4000-8000-000000000001',
      viewAs: 'org-wide',
      dimension: 'user',
      metric: 'cost',
      limit: 10,
    });

    expect(result.breakdown[0]).toMatchObject({ key: memberId, label: memberId });
  });

  test('resolves timeseries user split labels that appear in no other widget', async () => {
    const memberId = '00000000-0000-4000-8000-000000000099';
    const base = defaultQueryUsage();
    mockQueryUsage.mockImplementation(async (params: { queryLabel: string }) => {
      if (params.queryLabel === 'timeseries_day_split_user') {
        return [{ bucket: '2026-11-10T00:00:00.000Z', dim_user: memberId, value: 7 }];
      }
      return base(params);
    });
    mockVisibleMember({ id: memberId, name: 'Member', email: 'member@example.test' });
    mockEnsureOrganizationAccess.mockResolvedValue('billing_manager');

    const result = await callerFor().getDashboard({
      ...baseInput,
      organizationId: '00000000-0000-4000-8000-000000000001',
      viewAs: 'org-wide',
      splitBy: 'user',
    });

    expect(result.timeseries.data?.timeseries[0]?.label).toBe(memberId);
    expect(result.users).toEqual([{ id: memberId, name: 'Member', email: 'member@example.test' }]);
  });

  test('resolves active user filter labels even when no rollup plan applies', async () => {
    const memberId = '00000000-0000-4000-8000-000000000099';
    mockAuthorizeAndPlan.mockResolvedValue(null);
    mockVisibleMember({ id: memberId, name: 'Member', email: 'member@example.test' });
    mockEnsureOrganizationAccess.mockResolvedValue('billing_manager');

    const result = await callerFor().getDashboard({
      ...baseInput,
      organizationId: '00000000-0000-4000-8000-000000000001',
      viewAs: 'org-wide',
      userIds: [memberId],
      excludedUserIds: [memberId],
    });

    expect(mockQueryUsage).not.toHaveBeenCalled();
    expect(result.users).toEqual([{ id: memberId, name: 'Member', email: 'member@example.test' }]);
  });

  test('degrades to raw user labels when the label lookup fails transiently', async () => {
    const memberId = '00000000-0000-4000-8000-000000000099';
    const base = defaultQueryUsage();
    mockQueryUsage.mockImplementation(async (params: { queryLabel: string }) => {
      if (params.queryLabel === 'breakdown_by_user') {
        return [{ dim_user: memberId, value: 5 }];
      }
      return base(params);
    });
    (readDb as { select?: unknown }).select = jest.fn(() => {
      throw new Error('label lookup failed');
    });
    mockEnsureOrganizationAccess.mockResolvedValue('billing_manager');

    const result = await callerFor().getDashboard({
      ...baseInput,
      organizationId: '00000000-0000-4000-8000-000000000001',
      viewAs: 'org-wide',
      includeUserBreakdown: true,
    });

    expect(result.summary.data).toMatchObject({ costMicrodollars: 123 });
    expect(result.userBreakdown.data?.breakdown[0]).toMatchObject({
      key: memberId,
      label: memberId,
    });
    expect(result.users).toEqual([]);
  });

  test('still fails fast when the label lookup is unauthorized', async () => {
    const memberId = '00000000-0000-4000-8000-000000000099';
    const base = defaultQueryUsage();
    mockQueryUsage.mockImplementation(async (params: { queryLabel: string }) => {
      if (params.queryLabel === 'breakdown_by_user') {
        return [{ dim_user: memberId, value: 5 }];
      }
      return base(params);
    });
    mockEnsureOrganizationAccess.mockRejectedValue(
      new TRPCError({ code: 'UNAUTHORIZED', message: 'not allowed' })
    );

    await expect(
      callerFor().getDashboard({
        ...baseInput,
        organizationId: '00000000-0000-4000-8000-000000000001',
        viewAs: 'org-wide',
        includeUserBreakdown: true,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  test('stops scheduling queued widgets after a fail-fast widget failure', async () => {
    mockQueryUsage.mockImplementation(async (params: { queryLabel: string }) => {
      if (params.queryLabel === 'summary') {
        throw new TRPCError({ code: 'UNAUTHORIZED', message: 'not allowed' });
      }
      return rowsFor(params.queryLabel);
    });

    await expect(callerFor().getDashboard(baseInput)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockQueryUsage.mock.calls.length).toBe(3);
  });

  test('rethrows non-retryable per-widget auth failures', async () => {
    mockQueryUsage.mockImplementation(async (params: { queryLabel: string }) => {
      if (params.queryLabel.startsWith('timeseries')) {
        throw new TRPCError({ code: 'UNAUTHORIZED', message: 'not allowed' });
      }
      return rowsFor(params.queryLabel);
    });

    await expect(callerFor().getDashboard(baseInput)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });
});
