import { describe, expect, it } from 'vitest';

import {
  type CodingPlanBillingHistory,
  codingPlanDetailHref,
  codingPlanQuotaWindowKey,
  type CodingPlanSubscription,
  type CodingPlanSubscriptionDetail,
  type CodingPlanUsage,
  deriveCodingPlanDetailState,
  deriveCodingPlanUsageState,
  getCodingPlanQuotaDepletion,
  isCodingPlanQuotaLow,
  mergeCodingPlanBillingHistoryPages,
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

describe('coding plan quota helpers', () => {
  it('treats remaining quota at or below ten percent as low', () => {
    expect(isCodingPlanQuotaLow(10)).toBe(true);
    expect(isCodingPlanQuotaLow(5)).toBe(true);
    expect(isCodingPlanQuotaLow(0)).toBe(true);
    expect(isCodingPlanQuotaLow(10.01)).toBe(false);
    expect(isCodingPlanQuotaLow(11)).toBe(false);
    expect(isCodingPlanQuotaLow(100)).toBe(false);
  });

  it('maps every quota window unit to a localized copy key', () => {
    expect(codingPlanQuotaWindowKey('hour')).toBe('codingPlans.quotaWindowHour');
    expect(codingPlanQuotaWindowKey('day')).toBe('codingPlans.quotaWindowDay');
    expect(codingPlanQuotaWindowKey('week')).toBe('codingPlans.quotaWindowWeek');
    expect(codingPlanQuotaWindowKey('month')).toBe('codingPlans.quotaWindowMonth');
  });

  it('clamps the depleted percentage to the zero-to-one-hundred range', () => {
    expect(getCodingPlanQuotaDepletion(100)).toBe(0);
    expect(getCodingPlanQuotaDepletion(64)).toBe(36);
    expect(getCodingPlanQuotaDepletion(0)).toBe(100);
    expect(getCodingPlanQuotaDepletion(-25)).toBe(100);
    expect(getCodingPlanQuotaDepletion(150)).toBe(0);
  });
});

describe('deriveCodingPlanDetailState', () => {
  it('classifies loading, error, and ready states with stale refetches', () => {
    expect(
      deriveCodingPlanDetailState({ isPending: true, isError: false, data: undefined })
    ).toEqual({ kind: 'loading' });
    expect(
      deriveCodingPlanDetailState({ isPending: false, isError: true, data: undefined })
    ).toEqual({ kind: 'error' });
    const detail: CodingPlanSubscriptionDetail = subscription();
    expect(deriveCodingPlanDetailState({ isPending: false, isError: false, data: detail })).toEqual(
      { kind: 'ready', detail, stale: false }
    );
    expect(deriveCodingPlanDetailState({ isPending: false, isError: true, data: detail })).toEqual({
      kind: 'ready',
      detail,
      stale: true,
    });
  });
});

const usage = (remainingPercent: number): CodingPlanUsage => ({
  schemaVersion: 1,
  fetchedAt: '2026-01-01T12:00:00.000Z',
  subscription: {
    id: 'sub-active',
    planId: 'minimax-token-plan-plus',
    planName: 'Token Plan Plus',
    providerId: 'minimax',
    providerName: 'MiniMax',
    windows: [
      {
        id: 'five_hour',
        remainingPercent,
        resetsAt: '2026-01-01T17:00:00.000Z',
        period: { unit: 'hour', value: 5 },
      },
    ],
  },
});

describe('deriveCodingPlanUsageState', () => {
  it('classifies loading, unavailable, and ready quota reads', () => {
    expect(deriveCodingPlanUsageState({ isPending: true, data: undefined })).toEqual({
      kind: 'loading',
    });
    expect(deriveCodingPlanUsageState({ isPending: false, data: undefined })).toEqual({
      kind: 'unavailable',
    });
    const data = usage(80);
    expect(deriveCodingPlanUsageState({ isPending: false, data })).toEqual({
      kind: 'ready',
      usage: data,
    });
    expect(deriveCodingPlanUsageState({ isPending: true, data })).toEqual({
      kind: 'ready',
      usage: data,
    });
  });
});

function billingPage(
  ids: readonly string[],
  cursor: string | null,
  hasMore: boolean
): CodingPlanBillingHistory {
  return {
    entries: ids.map((id, index) => ({
      kind: 'credits' as const,
      id,
      date: `2026-01-0${index + 1}T00:00:00.000Z`,
      amountMicrodollars: 20_000_000,
      description: `Coding plan credit ${id}`,
    })),
    cursor,
    hasMore,
  };
}

describe('mergeCodingPlanBillingHistoryPages', () => {
  it('concatenates pages while dropping duplicate entry ids', () => {
    const merged = mergeCodingPlanBillingHistoryPages([
      billingPage(['entry-a', 'entry-b'], '25', true),
      billingPage(['entry-b', 'entry-c'], '50', true),
      billingPage(['entry-c', 'entry-d'], null, false),
    ]);
    expect(merged.entries.map(entry => entry.id)).toEqual([
      'entry-a',
      'entry-b',
      'entry-c',
      'entry-d',
    ]);
    expect(merged.hasMore).toBe(false);
  });

  it('reports the last page cursor flag and treats no pages as complete', () => {
    expect(mergeCodingPlanBillingHistoryPages([billingPage(['entry-a'], '25', true)]).hasMore).toBe(
      true
    );
    expect(mergeCodingPlanBillingHistoryPages([])).toEqual({ entries: [], hasMore: false });
  });
});

describe('codingPlanDetailHref', () => {
  it('encodes the subscription id into the profile detail route', () => {
    expect(codingPlanDetailHref('sub-active')).toBe(
      '/(app)/(tabs)/(3_profile)/coding-plans/sub-active'
    );
    expect(codingPlanDetailHref('sub/active')).toBe(
      '/(app)/(tabs)/(3_profile)/coding-plans/sub%2Factive'
    );
  });
});
