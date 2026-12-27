import { describe, expect, it } from 'vitest';

import {
  type CodingPlanBillingHistoryEntry,
  type CodingPlanDetail,
  type CodingPlanSubscription,
  type CodingPlanUsage,
  deriveCodingPlanBillingHistoryState,
  deriveCodingPlanDetailState,
  deriveCodingPlanUsageState,
  formatCodingPlanPrice,
  formatCodingPlanQuotaDuration,
  formatCodingPlanRemainingPercent,
  getCodingPlanQuotaDepletion,
  isCodingPlanQuotaLow,
  isCodingPlanRtlLocale,
  mergeCodingPlanBillingHistoryEntries,
  normalizeCodingPlanSubscriptionId,
} from './coding-plans';

function subscription(overrides: Partial<CodingPlanSubscription> = {}): CodingPlanSubscription {
  return {
    id: 'sub-active',
    planId: 'minimax-token-plan-plus',
    planName: 'Token Plan Plus',
    providerName: 'MiniMax',
    providerId: 'minimax',
    routeLabel: 'MiniMax via Kilo Gateway',
    features: [],
    canQueryUsage: true,
    hasInstalledByokKey: true,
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
    ...overrides,
  };
}

function usage(
  overrides: Partial<CodingPlanUsage['subscription']['windows'][number]>[] = []
): CodingPlanUsage {
  const windows = (
    overrides.length > 0
      ? overrides
      : [{ id: 'daily', remainingPercent: 60, resetsAt: '2026-01-16T00:00:00.000Z' }]
  ).map(window => ({
    id: window.id ?? 'daily',
    remainingPercent: window.remainingPercent ?? 60,
    resetsAt: window.resetsAt ?? '2026-01-16T00:00:00.000Z',
    startsAt: window.startsAt,
    period: window.period ?? { unit: 'day' as const, value: 1 },
  }));
  return {
    schemaVersion: 1,
    fetchedAt: '2026-01-15T12:00:00.000Z',
    subscription: {
      id: 'sub-active',
      planId: 'minimax-token-plan-plus',
      planName: 'Token Plan Plus',
      providerId: 'minimax',
      providerName: 'MiniMax',
      windows,
    },
  };
}

function billingEntry(id: string): CodingPlanBillingHistoryEntry {
  return {
    kind: 'credits',
    id,
    date: '2026-01-01T00:00:00.000Z',
    amountMicrodollars: 20_000_000,
    description: `Coding plan ${id}`,
  };
}

describe('coding plan detail and quota helpers', () => {
  it('treats a 10 percent remaining quota as low, and more than 10 percent as not low', () => {
    expect(isCodingPlanQuotaLow(0)).toBe(true);
    expect(isCodingPlanQuotaLow(10)).toBe(true);
    expect(isCodingPlanQuotaLow(10.01)).toBe(false);
    expect(isCodingPlanQuotaLow(50)).toBe(false);
  });

  it('clamps the depletion percentage to the progress range', () => {
    expect(getCodingPlanQuotaDepletion(75)).toBe(25);
    expect(getCodingPlanQuotaDepletion(0)).toBe(100);
    expect(getCodingPlanQuotaDepletion(100)).toBe(0);
    expect(getCodingPlanQuotaDepletion(-10)).toBe(100);
    expect(getCodingPlanQuotaDepletion(150)).toBe(0);
  });

  it('formats the remaining percentage in the active locale', () => {
    expect(formatCodingPlanRemainingPercent(10, 'en-US')).toBe('10%');
    expect(formatCodingPlanRemainingPercent(12.5, 'en-US')).toBe('12.5%');
  });

  it('formats quota durations with the locale unit agreement', () => {
    expect(formatCodingPlanQuotaDuration({ unit: 'hour', value: 5 }, 'en-US')).toBe('5 hours');
    expect(formatCodingPlanQuotaDuration({ unit: 'day', value: 1 }, 'en-US')).toBe('1 day');
    expect(formatCodingPlanQuotaDuration({ unit: 'hour', value: 5 }, 'ar')).toContain('ساعات');
  });

  it('detects right-to-left catalog locales', () => {
    expect(isCodingPlanRtlLocale('ar')).toBe(true);
    expect(isCodingPlanRtlLocale('ar-SA')).toBe(true);
    expect(isCodingPlanRtlLocale('en')).toBe(false);
  });

  it('isolates the price amount and opens right-to-left prices with an RTL base mark', () => {
    const monthly = (_key: string, options: Record<string, string | number>) =>
      `${String(options.amount)} per month`;
    const monthlyArabic = (_key: string, options: Record<string, string | number>) =>
      `${String(options.amount)} شهريًا`;
    expect(formatCodingPlanPrice('$20', 'en', { days: 30, t: monthly })).toBe('$20 per month');
    expect(formatCodingPlanPrice('$20', 'ar', { days: 30, t: monthlyArabic })).toBe(
      '\u200F\u2066$20\u2069 شهريًا'
    );
  });

  it('normalizes only a single UUID subscription id', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(normalizeCodingPlanSubscriptionId(id)).toBe(id);
    expect(normalizeCodingPlanSubscriptionId([id])).toBe(id);
    expect(normalizeCodingPlanSubscriptionId(undefined)).toBeNull();
    expect(normalizeCodingPlanSubscriptionId('')).toBeNull();
    expect(normalizeCodingPlanSubscriptionId('not-a-uuid')).toBeNull();
    expect(
      normalizeCodingPlanSubscriptionId([id, '00000000-0000-4000-8000-000000000002'])
    ).toBeNull();
  });

  it('derives detail loading, error, and ready states', () => {
    expect(deriveCodingPlanDetailState({ isPending: true, data: undefined })).toEqual({
      kind: 'loading',
    });
    expect(deriveCodingPlanDetailState({ isPending: false, data: undefined })).toEqual({
      kind: 'error',
    });
    const detail: CodingPlanDetail = subscription();
    expect(deriveCodingPlanDetailState({ isPending: false, data: detail })).toEqual({
      kind: 'ready',
      subscription: detail,
    });
  });

  it('derives usage loading, error, empty, and windows states', () => {
    expect(
      deriveCodingPlanUsageState({ isPending: true, isError: false, data: undefined })
    ).toEqual({ kind: 'loading' });
    expect(
      deriveCodingPlanUsageState({ isPending: false, isError: true, data: undefined })
    ).toEqual({ kind: 'error' });
    expect(
      deriveCodingPlanUsageState({ isPending: false, isError: false, data: undefined })
    ).toEqual({ kind: 'error' });
    const empty = usage();
    expect(
      deriveCodingPlanUsageState({
        isPending: false,
        isError: false,
        data: { ...empty, subscription: { ...empty.subscription, windows: [] } },
      })
    ).toEqual({ kind: 'empty' });
    const data = usage([{ id: 'hourly', remainingPercent: 20 }]);
    expect(deriveCodingPlanUsageState({ isPending: false, isError: false, data })).toEqual({
      kind: 'windows',
      windows: data.subscription.windows,
    });
  });

  it('merges billing history pages by id while preserving order', () => {
    const first = billingEntry('entry-1');
    const second = billingEntry('entry-2');
    const third = billingEntry('entry-3');
    expect(
      mergeCodingPlanBillingHistoryEntries([[first, second], [second, third], [first]])
    ).toEqual([first, second, third]);
  });

  it('derives billing history loading, error, empty, and paged states', () => {
    expect(
      deriveCodingPlanBillingHistoryState({
        entries: [],
        isPending: true,
        isError: false,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        hasMore: false,
      })
    ).toEqual({ kind: 'loading' });
    expect(
      deriveCodingPlanBillingHistoryState({
        entries: [],
        isPending: false,
        isError: true,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        hasMore: false,
      })
    ).toEqual({ kind: 'error' });
    expect(
      deriveCodingPlanBillingHistoryState({
        entries: [],
        isPending: false,
        isError: false,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        hasMore: false,
      })
    ).toEqual({ kind: 'empty', hasMore: false });
    const entries = [billingEntry('entry-1')];
    expect(
      deriveCodingPlanBillingHistoryState({
        entries,
        isPending: false,
        isError: false,
        isFetchingNextPage: true,
        isFetchNextPageError: true,
        hasMore: true,
      })
    ).toEqual({
      kind: 'entries',
      entries,
      hasMore: true,
      isLoadingMore: true,
      isLoadMoreError: true,
    });
  });
});
