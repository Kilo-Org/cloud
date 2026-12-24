import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import {
  KiloPassCadence,
  KiloPassPaymentProvider,
  KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';

const mockGetKiloPassStateForUser = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetUsageCoverage = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockReadProfileUsage = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockCaptureException = jest.fn<(...args: unknown[]) => unknown>();
const mockDbSelect = jest.fn<(...args: unknown[]) => unknown>();

jest.mock('@kilocode/web-shared/lib/kilo-pass/state', () => ({
  getKiloPassStateForUser: (...args: unknown[]) => mockGetKiloPassStateForUser(...args),
}));
jest.mock('@/lib/usage-analytics/coverage', () => ({
  getUsageCoverage: (...args: unknown[]) => mockGetUsageCoverage(...args),
}));
jest.mock('@/lib/profile-usage', () => ({
  readProfileUsage: (...args: unknown[]) => mockReadProfileUsage(...args),
}));
jest.mock('@/lib/usage-query', () => ({
  timedUsageQuery: async (
    _params: unknown,
    queryFn: (tx: unknown, options: { timeoutMs: number }) => Promise<unknown>
  ) => queryFn({}, { timeoutMs: 5000 }),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const db = {
    select: (...args: unknown[]) => mockDbSelect(...args),
    query: {},
  };
  return { db, readDb: db };
});
jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));
jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  getStripeClient: async () => ({}),
}));
jest.mock('@kilocode/web-shared/lib/kilo-pass/stripe-price-ids.server', () => ({
  getStripePriceIdForKiloPass: jest.fn(() => 'price_test_kilo_pass'),
}));
jest.mock('@/lib/kilo-pass/posthog-tracking', () => ({
  runAfterResponse: async (work: () => Promise<void>) => {
    await work();
  },
  trackKiloPassPurchaseCompleted: jest.fn(),
}));

let caller: { getState: (input?: { includeAverageMonthlyUsage?: boolean }) => Promise<any> };

beforeAll(async () => {
  const { kiloPassRouter } = await import('@/routers/kilo-pass-router');
  const createCaller = createCallerFactory(kiloPassRouter);
  caller = createCaller({ user: { id: 'user_recommendation_test' } } as never);
});

function coverage() {
  return {
    startDate: '2020-01-01T00:00:00.000Z',
    endDate: '2099-01-01T00:00:00.000Z',
  };
}

describe('kiloPass.getState recommendation inclusion', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDbSelect.mockImplementation(() => ({
      from: () => ({
        where: () => ({
          limit: async () => [],
        }),
      }),
    }));
    mockGetUsageCoverage.mockResolvedValue(coverage());
    mockReadProfileUsage.mockResolvedValue([
      {
        date: '2026-01-01',
        total_cost: 30_000_000,
        request_count: 1,
        total_input_tokens: 0,
        total_output_tokens: 0,
        total_cache_write_tokens: 0,
        total_cache_hit_tokens: 0,
      },
    ]);
  });

  it('keeps the previous response shape and skips usage queries by default', async () => {
    mockGetKiloPassStateForUser.mockResolvedValue(null);

    const result = await caller.getState();

    expect(result).toEqual({
      subscription: null,
      isEligibleForFirstMonthPromo: true,
    });
    expect(result).not.toHaveProperty('averageMonthlyUsageUsd');
    expect(mockReadProfileUsage).not.toHaveBeenCalled();
  });

  it('returns the trailing average usage with the state when requested', async () => {
    mockGetKiloPassStateForUser.mockResolvedValue(null);

    const result = await caller.getState({ includeAverageMonthlyUsage: true });

    expect(result).toEqual({
      subscription: null,
      isEligibleForFirstMonthPromo: true,
      averageMonthlyUsageUsd: 10,
    });
  });

  it('includes usage alongside an ended stored subscription', async () => {
    mockGetKiloPassStateForUser.mockResolvedValue({
      subscriptionId: 'kps_ended',
      stripeSubscriptionId: 'sub_ended',
      paymentProvider: KiloPassPaymentProvider.Stripe,
      providerSubscriptionId: 'sub_ended',
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'canceled',
      cancelAtPeriodEnd: false,
      currentStreakMonths: 1,
      nextYearlyIssueAt: null,
      startedAt: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-02-01T00:00:00.000Z',
      resumesAt: null,
      nextBonusCreditsUsd: null,
      nextBillingAt: null,
      isFirstTimeSubscriberEver: false,
      currentPeriodBaseCreditsUsd: 19,
      currentPeriodUsageUsd: 0,
      currentPeriodHostingCostUsd: 0,
      currentPeriodBonusCreditsUsd: null,
      currentPeriodBonus: {
        status: 'available',
        kind: null,
        actualAmountUsd: null,
        projectedAmountUsd: null,
      },
      isBonusUnlocked: false,
      isBonusAvailableToUnlock: false,
      refillAt: null,
      scheduledChange: null,
    });

    const result = await caller.getState({ includeAverageMonthlyUsage: true });

    expect(result.subscription?.status).toBe('canceled');
    expect(result.averageMonthlyUsageUsd).toBe(10);
  });

  it('returns null usage without reporting when coverage is unavailable', async () => {
    mockGetKiloPassStateForUser.mockResolvedValue(null);
    mockGetUsageCoverage.mockResolvedValue(null);

    const result = await caller.getState({ includeAverageMonthlyUsage: true });

    expect(result.averageMonthlyUsageUsd).toBeNull();
    expect(mockReadProfileUsage).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('returns null usage and reports unexpected rollup errors', async () => {
    mockGetKiloPassStateForUser.mockResolvedValue(null);
    const failure = new Error('usage rollup failed');
    mockReadProfileUsage.mockRejectedValue(failure);

    const result = await caller.getState({ includeAverageMonthlyUsage: true });

    expect(result.averageMonthlyUsageUsd).toBeNull();
    expect(mockCaptureException).toHaveBeenCalledWith(failure);
  });
});
