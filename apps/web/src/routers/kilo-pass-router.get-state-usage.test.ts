import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type Stripe from 'stripe';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilo_pass_subscriptions } from '@kilocode/db/schema';
import {
  KiloPassCadence,
  KiloPassPaymentProvider,
  KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

const mockGetUsageCoverage = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockReadProfileUsage = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockCaptureException = jest.fn<(...args: unknown[]) => void>();

jest.mock('@/lib/usage-analytics/coverage', () => ({
  ...(jest.requireActual('@/lib/usage-analytics/coverage') as Record<string, unknown>),
  getUsageCoverage: (...args: unknown[]) => mockGetUsageCoverage(...args),
}));

jest.mock('@/lib/profile-usage', () => ({
  ...(jest.requireActual('@/lib/profile-usage') as Record<string, unknown>),
  readProfileUsage: (...args: unknown[]) => mockReadProfileUsage(...args),
}));

jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const stripeMock = {
    subscriptions: { retrieve: jest.fn() },
  };
  return {
    getStripeClient: async () => stripeMock,
    __stripeMock: stripeMock,
  };
});

jest.mock('@sentry/nextjs', () => ({
  ...(jest.requireActual('@sentry/nextjs') as Record<string, unknown>),
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

type StripeMock = { subscriptions: { retrieve: ReturnType<typeof jest.fn> } };

function getStripeMock(): StripeMock {
  const mod: { __stripeMock: StripeMock } = jest.requireMock(
    '@kilocode/web-shared/lib/stripe-client'
  );
  return mod.__stripeMock;
}

let createCallerForUser: (userId: string) => Promise<unknown>;

async function insertSubscription(params: {
  kiloUserId: string;
  stripeSubscriptionId: string;
  status: Stripe.Subscription.Status;
  tier: KiloPassTier;
  cadence: KiloPassCadence;
}) {
  const now = new Date().toISOString();
  const isEnded =
    params.status === 'canceled' ||
    params.status === 'unpaid' ||
    params.status === 'incomplete_expired';
  await db.insert(kilo_pass_subscriptions).values({
    kilo_user_id: params.kiloUserId,
    payment_provider: KiloPassPaymentProvider.Stripe,
    provider_subscription_id: params.stripeSubscriptionId,
    stripe_subscription_id: params.stripeSubscriptionId,
    tier: params.tier,
    cadence: params.cadence,
    status: params.status,
    cancel_at_period_end: false,
    current_streak_months: 1,
    next_yearly_issue_at: null,
    started_at: '2026-06-01T00:00:00.000Z',
    ended_at: isEnded ? now : null,
  });
}

type GetStateCaller = {
  kiloPass: {
    getState: (input?: { includeAverageMonthlyUsage?: boolean }) => Promise<{
      subscription: { status: string } | null;
      isEligibleForFirstMonthPromo: boolean;
      averageMonthlyUsageUsd?: number | null;
    }>;
  };
};

describe('kiloPass.getState average usage', () => {
  beforeAll(async () => {
    ({ createCallerForUser } = await import('@/routers/test-utils'));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUsageCoverage.mockResolvedValue({
      startDate: '2020-01-01T00:00:00.000Z',
      endDate: '2099-01-01T00:00:00.000Z',
    });
    mockReadProfileUsage.mockResolvedValue([{ total_cost: 147_030_000 }]);
    const stripeMock = getStripeMock();
    stripeMock.subscriptions.retrieve.mockReset();
    stripeMock.subscriptions.retrieve.mockResolvedValue({
      id: 'sub_test_active_usage',
      status: 'active',
      items: {
        data: [
          {
            current_period_start: Math.floor(Date.parse('2026-07-01T00:00:00.000Z') / 1000),
            current_period_end: Math.floor(Date.parse('2026-08-01T00:00:00.000Z') / 1000),
          },
        ],
      },
    });
  });

  it('preserves the prior response shape and skips usage when input is omitted', async () => {
    const user = await insertTestUser();
    const caller = (await createCallerForUser(user.id)) as GetStateCaller;

    const result = await caller.kiloPass.getState();

    expect(result).toEqual({
      subscription: null,
      isEligibleForFirstMonthPromo: true,
    });
    expect(mockGetUsageCoverage).not.toHaveBeenCalled();
    expect(mockReadProfileUsage).not.toHaveBeenCalled();
  });

  it('skips usage when includeAverageMonthlyUsage is false', async () => {
    const user = await insertTestUser();
    const caller = (await createCallerForUser(user.id)) as GetStateCaller;

    const result = await caller.kiloPass.getState({ includeAverageMonthlyUsage: false });

    expect(result).toEqual({
      subscription: null,
      isEligibleForFirstMonthPromo: true,
    });
    expect(mockGetUsageCoverage).not.toHaveBeenCalled();
    expect(mockReadProfileUsage).not.toHaveBeenCalled();
  });

  it('returns trailing average usage for a user without a subscription', async () => {
    const user = await insertTestUser();
    const caller = (await createCallerForUser(user.id)) as GetStateCaller;

    const result = await caller.kiloPass.getState({ includeAverageMonthlyUsage: true });

    expect(result).toEqual({
      subscription: null,
      isEligibleForFirstMonthPromo: true,
      averageMonthlyUsageUsd: 49.01,
    });
    expect(mockReadProfileUsage).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('returns average usage alongside an ended subscription', async () => {
    const user = await insertTestUser();
    await insertSubscription({
      kiloUserId: user.id,
      stripeSubscriptionId: `sub_test_ended_usage_${user.id}`,
      status: 'canceled',
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
    });
    const caller = (await createCallerForUser(user.id)) as GetStateCaller;

    const result = await caller.kiloPass.getState({ includeAverageMonthlyUsage: true });

    expect(result.subscription).toEqual(expect.objectContaining({ status: 'canceled' }));
    expect(result.isEligibleForFirstMonthPromo).toBe(false);
    expect(result.averageMonthlyUsageUsd).toBe(49.01);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('returns null usage when trailing coverage is unavailable', async () => {
    mockGetUsageCoverage.mockResolvedValue(null);
    const user = await insertTestUser();
    const caller = (await createCallerForUser(user.id)) as GetStateCaller;

    const result = await caller.kiloPass.getState({ includeAverageMonthlyUsage: true });

    expect(result).toEqual({
      subscription: null,
      isEligibleForFirstMonthPromo: true,
      averageMonthlyUsageUsd: null,
    });
    expect(mockReadProfileUsage).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('returns null usage and reports unexpected usage query failures without failing state', async () => {
    const failure = new Error('usage query failed');
    mockReadProfileUsage.mockRejectedValue(failure);
    const user = await insertTestUser();
    const caller = (await createCallerForUser(user.id)) as GetStateCaller;

    const result = await caller.kiloPass.getState({ includeAverageMonthlyUsage: true });

    expect(result).toEqual({
      subscription: null,
      isEligibleForFirstMonthPromo: true,
      averageMonthlyUsageUsd: null,
    });
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Usage data temporarily unavailable',
      })
    );
  });

  it('degrades to null usage within the state budget when usage history is slow', async () => {
    const slowCoverage = Promise.withResolvers<unknown>();
    const coverageCalled = Promise.withResolvers<void>();
    mockGetUsageCoverage.mockImplementation(() => {
      coverageCalled.resolve();
      return slowCoverage.promise;
    });
    const user = await insertTestUser();
    const caller = (await createCallerForUser(user.id)) as GetStateCaller;

    jest.useFakeTimers();
    try {
      const resultPromise = caller.kiloPass.getState({ includeAverageMonthlyUsage: true });
      await coverageCalled.promise;
      await jest.advanceTimersByTimeAsync(1200);

      await expect(resultPromise).resolves.toEqual({
        subscription: null,
        isEligibleForFirstMonthPromo: true,
        averageMonthlyUsageUsd: null,
      });
      expect(mockReadProfileUsage).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
      slowCoverage.resolve(null);
    }
  });

  it('does not leak a late usage rejection after the state budget timeout', async () => {
    const slowCoverage = Promise.withResolvers<unknown>();
    const coverageCalled = Promise.withResolvers<void>();
    mockGetUsageCoverage.mockImplementation(() => {
      coverageCalled.resolve();
      return slowCoverage.promise;
    });
    const user = await insertTestUser();
    const caller = (await createCallerForUser(user.id)) as GetStateCaller;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    jest.useFakeTimers();
    try {
      const resultPromise = caller.kiloPass.getState({ includeAverageMonthlyUsage: true });
      await coverageCalled.promise;
      await jest.advanceTimersByTimeAsync(1200);

      await expect(resultPromise).resolves.toEqual({
        subscription: null,
        isEligibleForFirstMonthPromo: true,
        averageMonthlyUsageUsd: null,
      });

      jest.useRealTimers();
      slowCoverage.reject(new Error('late usage failure'));
      await new Promise(resolve => setImmediate(resolve));

      expect(unhandled).toEqual([]);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('treats a usage query timeout as an expected degradation', async () => {
    mockReadProfileUsage.mockRejectedValue(
      new TRPCError({ code: 'TIMEOUT', message: 'Usage data temporarily unavailable' })
    );
    const user = await insertTestUser();
    const caller = (await createCallerForUser(user.id)) as GetStateCaller;

    const result = await caller.kiloPass.getState({ includeAverageMonthlyUsage: true });

    expect(result).toEqual({
      subscription: null,
      isEligibleForFirstMonthPromo: true,
      averageMonthlyUsageUsd: null,
    });
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('skips usage for an active subscription and omits the field', async () => {
    const user = await insertTestUser();
    const stripeSubscriptionId = `sub_test_active_usage_${user.id}`;
    await insertSubscription({
      kiloUserId: user.id,
      stripeSubscriptionId,
      status: 'active',
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
    });
    getStripeMock().subscriptions.retrieve.mockResolvedValue({
      id: stripeSubscriptionId,
      status: 'active',
      items: {
        data: [
          {
            current_period_start: Math.floor(Date.parse('2026-07-01T00:00:00.000Z') / 1000),
            current_period_end: Math.floor(Date.parse('2026-08-01T00:00:00.000Z') / 1000),
          },
        ],
      },
    });
    const caller = (await createCallerForUser(user.id)) as GetStateCaller;

    const result = await caller.kiloPass.getState({ includeAverageMonthlyUsage: true });

    expect(result.subscription).toEqual(expect.objectContaining({ status: 'active' }));
    expect(result).not.toHaveProperty('averageMonthlyUsageUsd');
    expect(mockGetUsageCoverage).not.toHaveBeenCalled();
    expect(mockReadProfileUsage).not.toHaveBeenCalled();
  });
});
