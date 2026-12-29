import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import type * as SentryModule from '@sentry/nextjs';
import type CreditCategoryDetailPageComponent from './page';
import type {
  AdminStepUpGate as AdminStepUpGateComponent,
  requireAdminPage as requireAdminPageFn,
} from '@/lib/admin/require-admin-page';
import type * as CreditCategoryStatsModule from '@/lib/admin/credit-category-stats';
import type {
  CreditCategoryAggregateStats,
  getCachedCreditCategoryStats as getCachedCreditCategoryStatsFn,
} from '@/lib/admin/credit-category-stats';
import type { getPromoCreditCategory as getPromoCreditCategoryFn } from '@kilocode/web-shared/lib/promoCreditCategories';
import { collectElements, hydratedQueryData } from '@/tests/helpers/react-tree.helper';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/admin/require-admin-page', () => ({
  requireAdminPage: jest.fn(),
  AdminStepUpGate: () => null,
}));
jest.mock('@/lib/admin/credit-category-stats', () => {
  const actual = jest.requireActual<typeof CreditCategoryStatsModule>(
    '@/lib/admin/credit-category-stats'
  );
  return { ...actual, getCachedCreditCategoryStats: jest.fn() };
});
jest.mock('@kilocode/web-shared/lib/promoCreditCategories', () => ({
  getPromoCreditCategory: jest.fn(),
}));
jest.mock('@/app/admin/components/AdminPage', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
}));
jest.mock('@/components/ui/breadcrumb', () => ({
  BreadcrumbItem: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  BreadcrumbLink: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  BreadcrumbPage: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  BreadcrumbSeparator: () => null,
}));
jest.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
}));
jest.mock('./CreditCategoryStats', () => ({ CreditCategoryStats: () => null }));
jest.mock('../CreditCategoryUsers', () => ({ CreditCategoryUsersTable: () => null }));

let CreditCategoryDetailPage: typeof CreditCategoryDetailPageComponent;
let AdminStepUpGate: typeof AdminStepUpGateComponent;
let requireAdminPage: jest.MockedFunction<typeof requireAdminPageFn>;
let PAID_CREDIT_CATEGORY_KEY: string;
let mockGetCachedStats: jest.MockedFunction<typeof getCachedCreditCategoryStatsFn>;
let mockGetPromoCategory: jest.MockedFunction<typeof getPromoCreditCategoryFn>;
let mockCaptureException: jest.MockedFunction<typeof SentryModule.captureException>;
let DEFAULT_SERVER_PREFETCH_TIMEOUT_MS: number;

beforeAll(async () => {
  const [pageModule, adminModule, statsModule, promoModule, sentryModule, prefetchModule] =
    await Promise.all([
      import('./page'),
      import('@/lib/admin/require-admin-page'),
      import('@/lib/admin/credit-category-stats'),
      import('@kilocode/web-shared/lib/promoCreditCategories'),
      import('@sentry/nextjs'),
      import('@/lib/trpc/server-prefetch'),
    ]);
  DEFAULT_SERVER_PREFETCH_TIMEOUT_MS = prefetchModule.DEFAULT_SERVER_PREFETCH_TIMEOUT_MS;
  CreditCategoryDetailPage = pageModule.default;
  AdminStepUpGate = adminModule.AdminStepUpGate;
  requireAdminPage = jest.mocked(adminModule.requireAdminPage);
  PAID_CREDIT_CATEGORY_KEY = statsModule.PAID_CREDIT_CATEGORY_KEY;
  mockGetCachedStats = jest.mocked(statsModule.getCachedCreditCategoryStats);
  mockGetPromoCategory = jest.mocked(promoModule.getPromoCreditCategory);
  mockCaptureException = jest.mocked(sentryModule.captureException);
});

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flushMicrotasks() {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

function makeStats(credit_category: string | null): CreditCategoryAggregateStats {
  return {
    credit_category,
    user_count: 5,
    credit_count: 10,
    total_dollars: 12.5,
    user_count_last_week: 2,
    credit_count_last_week: 3,
    total_dollars_last_week: 4.5,
    first_used_at: '2026-01-01T00:00:00.000Z',
    last_used_at: '2026-01-02T00:00:00.000Z',
    blocked_user_count: 0,
  };
}

function authorize() {
  requireAdminPage.mockResolvedValue({
    user: { id: 'admin-1' } as never,
    stepUp: null,
  });
}

describe('CreditCategoryDetailPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    authorize();
    mockGetPromoCategory.mockResolvedValue(undefined);
    mockGetCachedStats.mockResolvedValue([]);
  });

  it('returns the step-up gate without reading stats when the admin is not authorized', async () => {
    requireAdminPage.mockResolvedValue({
      user: null,
      stepUp: { code: 'STEP_UP_REQUIRED' } as never,
    });

    const result = await CreditCategoryDetailPage({
      params: Promise.resolve({ key: 'promo' }),
    });

    expect(result.type).toBe(AdminStepUpGate);
    expect(mockGetCachedStats).not.toHaveBeenCalled();
    expect(mockGetPromoCategory).not.toHaveBeenCalled();
  });

  it('does not start stats loading until admin authorization resolves', async () => {
    const auth = createDeferred<Awaited<ReturnType<typeof requireAdminPageFn>>>();
    requireAdminPage.mockReturnValue(auth.promise);

    const pagePromise = CreditCategoryDetailPage({
      params: Promise.resolve({ key: 'promo' }),
    });
    await flushMicrotasks();
    expect(mockGetCachedStats).not.toHaveBeenCalled();

    auth.resolve({ user: { id: 'admin-1' } as never, stepUp: null });
    await pagePromise;
    expect(mockGetCachedStats).toHaveBeenCalledWith('promo');
  });

  it('runs the promo category lookup and stats load in parallel', async () => {
    const category = createDeferred<Awaited<ReturnType<typeof getPromoCreditCategoryFn>>>();
    const stats = createDeferred<CreditCategoryAggregateStats[]>();
    mockGetPromoCategory.mockReturnValue(category.promise);
    mockGetCachedStats.mockReturnValue(stats.promise);

    const pagePromise = CreditCategoryDetailPage({
      params: Promise.resolve({ key: 'promo' }),
    });
    await flushMicrotasks();

    expect(mockGetPromoCategory).toHaveBeenCalledWith('promo');
    expect(mockGetCachedStats).toHaveBeenCalledWith('promo');

    category.resolve({
      credit_category: 'promo',
      adminUI_label: 'Promo Credits',
      is_idempotent: true,
    });
    stats.resolve([makeStats('promo')]);

    const result = await pagePromise;
    expect(hydratedQueryData(result, ['credit-category-stats', 'promo'])).toEqual(
      expect.objectContaining({
        credit_category: 'promo',
        adminUI_label: 'Promo Credits',
        user_count: 5,
        total_dollars: 12.5,
      })
    );
  });

  it('hydrates paid category stats with the shared paid metadata', async () => {
    mockGetCachedStats.mockResolvedValue([makeStats(null)]);

    const result = await CreditCategoryDetailPage({
      params: Promise.resolve({ key: PAID_CREDIT_CATEGORY_KEY }),
    });

    expect(mockGetPromoCategory).not.toHaveBeenCalled();
    expect(hydratedQueryData(result, ['credit-category-stats', PAID_CREDIT_CATEGORY_KEY])).toEqual(
      expect.objectContaining({
        credit_category: PAID_CREDIT_CATEGORY_KEY,
        adminUI_label: 'Paid Credits',
        description: 'Credits purchased by users',
      })
    );
  });

  it('reports a stats prefetch failure to Sentry without hydrating the query', async () => {
    const failure = new Error('stats unavailable');
    mockGetCachedStats.mockRejectedValue(failure);

    const result = await CreditCategoryDetailPage({
      params: Promise.resolve({ key: 'promo' }),
    });

    expect(mockCaptureException).toHaveBeenCalledWith(failure);
    const boundary = collectElements(result).find(element => element.type === HydrationBoundary);
    expect(boundary).toBeDefined();
    const client = new QueryClient();
    hydrate(client, boundary?.props.state as Parameters<typeof hydrate>[1]);
    expect(client.getQueryData(['credit-category-stats', 'promo'])).toBeUndefined();
    client.clear();
  });

  it('hydrates a null payload when the category has no stats rows', async () => {
    mockGetCachedStats.mockResolvedValue([]);

    const result = await CreditCategoryDetailPage({
      params: Promise.resolve({ key: 'promo' }),
    });

    expect(hydratedQueryData(result, ['credit-category-stats', 'promo'])).toBeNull();
  });

  it('renders without hydrating stats when the stats prefetch exceeds the timeout', async () => {
    jest.useFakeTimers();
    try {
      const stats = createDeferred<CreditCategoryAggregateStats[]>();
      mockGetCachedStats.mockReturnValue(stats.promise);

      const pagePromise = CreditCategoryDetailPage({
        params: Promise.resolve({ key: 'promo' }),
      });
      await flushMicrotasks();
      await jest.advanceTimersByTimeAsync(DEFAULT_SERVER_PREFETCH_TIMEOUT_MS);

      const result = await pagePromise;
      expect(mockCaptureException).not.toHaveBeenCalled();
      const boundary = collectElements(result).find(element => element.type === HydrationBoundary);
      const client = new QueryClient();
      hydrate(client, boundary?.props.state as Parameters<typeof hydrate>[1]);
      expect(client.getQueryData(['credit-category-stats', 'promo'])).toBeUndefined();
      client.clear();

      stats.resolve([makeStats('promo')]);
      await flushMicrotasks();
    } finally {
      jest.useRealTimers();
    }
  });
});
