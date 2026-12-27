/* oxlint-disable max-lines -- pure helpers and their state machines live beside the list suite */
import { describe, expect, it } from 'vitest';

import {
  codingPlanAttentionNoteKey,
  codingPlanBillingDateLabelKey,
  type CodingPlanBillingEntry,
  type CodingPlanQuotaWindow,
  codingPlanStatusLabelKey,
  type CodingPlanSubscription,
  deriveCodingPlanBillingHistoryState,
  deriveCodingPlanDetailState,
  deriveCodingPlansListState,
  deriveCodingPlanUsageState,
  formatCodingPlanQuotaPeriod,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus,
  getCodingPlanQuotaFilledSegments,
  getCodingPlanQuotaRemaining,
  isCodingPlanQuotaLow,
  partitionCodingPlanSubscriptions,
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

describe('getCodingPlanDisplayStatus', () => {
  it('maps an active subscription set to cancel to pending_cancellation', () => {
    expect(getCodingPlanDisplayStatus(subscription({ cancelAtPeriodEnd: true }))).toBe(
      'pending_cancellation'
    );
    expect(codingPlanStatusLabelKey('pending_cancellation')).toBe(
      'organization.kiloPass.canceling'
    );
  });

  it('keeps the server status for every other subscription', () => {
    expect(getCodingPlanDisplayStatus(subscription())).toBe('active');
    expect(getCodingPlanDisplayStatus(subscription({ status: 'past_due' }))).toBe('past_due');
    expect(
      getCodingPlanDisplayStatus(subscription({ status: 'canceled', cancelAtPeriodEnd: true }))
    ).toBe('canceled');
    expect(codingPlanStatusLabelKey('past_due')).toBe('kiloPass.statusPastDue');
    expect(codingPlanStatusLabelKey('canceled')).toBe('codingPlans.statusCanceled');
  });

  it('keeps past_due over cancelAtPeriodEnd', () => {
    const pastDue = subscription({ status: 'past_due', cancelAtPeriodEnd: true });
    expect(getCodingPlanDisplayStatus(pastDue)).toBe('past_due');
  });
});

describe('getCodingPlanBillingDate', () => {
  it('uses the cancellation time, or the period end when it is absent, for ended plans', () => {
    expect(
      getCodingPlanBillingDate(
        subscription({
          status: 'canceled',
          canceledAt: '2026-01-02T12:00:00.000Z',
          creditRenewalAt: '2026-02-20T12:00:00.000Z',
        })
      )
    ).toEqual({ kind: 'ended', date: '2026-01-02T12:00:00.000Z' });
    expect(
      getCodingPlanBillingDate(subscription({ status: 'canceled', canceledAt: null }))
    ).toEqual({ kind: 'ended', date: '2026-01-31T00:00:00.000Z' });
  });

  it('prefers ended plans over cancelAtPeriodEnd and falls back to the period end', () => {
    const base = { status: 'canceled' as const, cancelAtPeriodEnd: true };
    for (const [canceledAt, date] of [
      ['2026-01-02T12:00:00.000Z', '2026-01-02T12:00:00.000Z'],
      [null, '2026-01-31T00:00:00.000Z'],
    ] as const) {
      const plan = subscription({ ...base, canceledAt });
      expect(getCodingPlanBillingDate(plan)).toEqual({ kind: 'ended', date });
    }
  });

  it('uses the grace deadline for past-due plans', () => {
    expect(
      getCodingPlanBillingDate(
        subscription({
          status: 'past_due',
          paymentGraceExpiresAt: '2026-01-15T12:00:00.000Z',
          creditRenewalAt: '2026-02-20T12:00:00.000Z',
        })
      )
    ).toEqual({ kind: 'grace', date: '2026-01-15T12:00:00.000Z' });
    expect(getCodingPlanBillingDate(subscription({ status: 'past_due' }))).toEqual({
      kind: 'grace',
      date: '2026-01-31T00:00:00.000Z',
    });
  });

  it('prefers grace deadlines over cancelAtPeriodEnd for past-due plans', () => {
    const base = { status: 'past_due' as const, cancelAtPeriodEnd: true };
    for (const [paymentGraceExpiresAt, date] of [
      ['2026-01-15T12:00:00.000Z', '2026-01-15T12:00:00.000Z'],
      [null, '2026-01-31T00:00:00.000Z'],
    ] as const) {
      const plan = subscription({ ...base, paymentGraceExpiresAt });
      expect(getCodingPlanBillingDate(plan)).toEqual({ kind: 'grace', date });
    }
  });

  it('uses the period end for cancelling plans and the credit renewal for active plans', () => {
    expect(
      getCodingPlanBillingDate(
        subscription({
          cancelAtPeriodEnd: true,
          currentPeriodEnd: '2026-01-31T00:00:00.000Z',
          creditRenewalAt: '2026-02-20T12:00:00.000Z',
        })
      )
    ).toEqual({ kind: 'access-ends', date: '2026-01-31T00:00:00.000Z' });
    expect(
      getCodingPlanBillingDate(
        subscription({
          currentPeriodEnd: '2026-01-31T00:00:00.000Z',
          creditRenewalAt: '2026-02-20T12:00:00.000Z',
        })
      )
    ).toEqual({ kind: 'renews', date: '2026-02-20T12:00:00.000Z' });
  });

  it('maps each billing date kind to its label key', () => {
    expect(codingPlanBillingDateLabelKey('ended')).toBe('codingPlans.billingDateEndedAt');
    expect(codingPlanBillingDateLabelKey('grace')).toBe('codingPlans.billingDateGraceExpires');
    expect(codingPlanBillingDateLabelKey('access-ends')).toBe('codingPlans.billingDateAccessEnds');
    expect(codingPlanBillingDateLabelKey('renews')).toBe('codingPlans.billingDateRenewsAt');
  });
});

describe('partitionCodingPlanSubscriptions', () => {
  it('orders live plans by attention and billing date, and ended plans newest first', () => {
    const active = subscription({
      id: 'sub-active',
      creditRenewalAt: '2026-02-10T00:00:00.000Z',
    });
    const cancelling = subscription({
      id: 'sub-cancelling',
      cancelAtPeriodEnd: true,
      currentPeriodEnd: '2026-02-01T00:00:00.000Z',
    });
    const pastDue = subscription({
      id: 'sub-past-due',
      status: 'past_due',
      paymentGraceExpiresAt: '2026-01-20T00:00:00.000Z',
    });
    const endedOlder = subscription({
      id: 'sub-ended-older',
      status: 'canceled',
      canceledAt: '2026-01-03T00:00:00.000Z',
    });
    const endedNewer = subscription({
      id: 'sub-ended-newer',
      status: 'canceled',
      canceledAt: '2026-01-08T00:00:00.000Z',
    });
    const input = [active, endedOlder, cancelling, endedNewer, pastDue];

    const groups = partitionCodingPlanSubscriptions(input);

    expect(groups.live.map(item => item.id)).toEqual([
      'sub-past-due',
      'sub-cancelling',
      'sub-active',
    ]);
    expect(groups.ended.map(item => item.id)).toEqual(['sub-ended-newer', 'sub-ended-older']);
    expect(input.map(item => item.id)).toEqual([
      'sub-active',
      'sub-ended-older',
      'sub-cancelling',
      'sub-ended-newer',
      'sub-past-due',
    ]);
  });

  it('orders live plans by status rank before billing date and id', () => {
    const active = subscription({
      id: 'sub-a',
      creditRenewalAt: '2026-02-01T00:00:00.000Z',
    });
    const cancelling = subscription({
      id: 'sub-cancelling',
      cancelAtPeriodEnd: true,
      currentPeriodEnd: '2026-02-15T00:00:00.000Z',
    });
    const pastDue = subscription({
      id: 'sub-past-due',
      status: 'past_due',
      paymentGraceExpiresAt: '2026-03-01T00:00:00.000Z',
    });

    const groups = partitionCodingPlanSubscriptions([active, cancelling, pastDue]);

    expect(groups.live.map(item => item.id)).toEqual(['sub-past-due', 'sub-cancelling', 'sub-a']);
  });

  it('orders live plans sharing a status by billing date ascending before id', () => {
    const later = subscription({
      id: 'sub-a-date',
      creditRenewalAt: '2026-02-10T00:00:00.000Z',
    });
    const earlier = subscription({
      id: 'sub-z-date',
      creditRenewalAt: '2026-02-01T00:00:00.000Z',
    });

    const groups = partitionCodingPlanSubscriptions([later, earlier]);

    expect(groups.live.map(item => item.id)).toEqual(['sub-z-date', 'sub-a-date']);
  });

  it('tie-breaks live plans sharing status and billing date by id ascending', () => {
    const second = subscription({
      id: 'sub-b',
      creditRenewalAt: '2026-02-01T00:00:00.000Z',
    });
    const first = subscription({
      id: 'sub-a',
      creditRenewalAt: '2026-02-01T00:00:00.000Z',
    });

    const groups = partitionCodingPlanSubscriptions([second, first]);

    expect(groups.live.map(item => item.id)).toEqual(['sub-a', 'sub-b']);
  });

  it('tie-breaks ended plans sharing a billing date by id ascending', () => {
    const second = subscription({
      id: 'sub-ended-b',
      status: 'canceled',
      canceledAt: '2026-01-05T00:00:00.000Z',
    });
    const first = subscription({
      id: 'sub-ended-a',
      status: 'canceled',
      canceledAt: '2026-01-05T00:00:00.000Z',
    });

    const groups = partitionCodingPlanSubscriptions([second, first]);

    expect(groups.ended.map(item => item.id)).toEqual(['sub-ended-a', 'sub-ended-b']);
  });

  it('orders ended plans by billing date descending when the newer id sorts last', () => {
    const plan = (id: string, canceledAt: string) =>
      subscription({ id, status: 'canceled', canceledAt });
    const groups = partitionCodingPlanSubscriptions([
      plan('sub-ended-a-older', '2026-01-03T00:00:00.000Z'),
      plan('sub-ended-z-newer', '2026-01-08T00:00:00.000Z'),
    ]);

    expect(groups.ended.map(item => item.id)).toEqual(['sub-ended-z-newer', 'sub-ended-a-older']);
  });
});

describe('deriveCodingPlansListState', () => {
  it('classifies loading, error, empty and rows states', () => {
    expect(
      deriveCodingPlansListState({ isPending: true, isError: false, data: undefined })
    ).toEqual({ kind: 'loading' });
    expect(
      deriveCodingPlansListState({ isPending: false, isError: true, data: undefined })
    ).toEqual({ kind: 'error' });
    expect(deriveCodingPlansListState({ isPending: false, isError: false, data: [] })).toEqual({
      kind: 'empty',
      stale: false,
    });

    const active = subscription({ id: 'sub-active' });
    const ended = subscription({
      id: 'sub-ended',
      status: 'canceled',
      canceledAt: '2026-01-02T00:00:00.000Z',
    });
    expect(
      deriveCodingPlansListState({ isPending: false, isError: false, data: [active, ended] })
    ).toEqual({
      kind: 'rows',
      live: [active],
      ended: [ended],
      stale: false,
    });
  });

  it('marks an empty list stale when a background refetch fails', () => {
    expect(deriveCodingPlansListState({ isPending: false, isError: true, data: [] })).toEqual({
      kind: 'empty',
      stale: true,
    });
  });

  it('keeps retained rows and marks them stale when a background refetch fails', () => {
    const active = subscription({ id: 'sub-active' });
    expect(deriveCodingPlansListState({ isPending: false, isError: true, data: [active] })).toEqual(
      {
        kind: 'rows',
        live: [active],
        ended: [],
        stale: true,
      }
    );
  });

  it('names the attention notes only for past-due and cancelling subscriptions', () => {
    expect(codingPlanAttentionNoteKey('past_due')).toBe('codingPlans.attentionPastDue');
    expect(codingPlanAttentionNoteKey('pending_cancellation')).toBe(
      'codingPlans.attentionPendingCancellation'
    );
    expect(codingPlanAttentionNoteKey('active')).toBeNull();
    expect(codingPlanAttentionNoteKey('canceled')).toBeNull();
  });
});

function quotaWindow(overrides: Partial<CodingPlanQuotaWindow> = {}): CodingPlanQuotaWindow {
  return {
    id: 'five_hour',
    remainingPercent: 82,
    resetsAt: '2026-02-01T17:00:00.000Z',
    period: { unit: 'hour', value: 5 },
    ...overrides,
  };
}

function billingEntry(overrides: Partial<CodingPlanBillingEntry> = {}): CodingPlanBillingEntry {
  return {
    kind: 'credits',
    id: 'billing-entry-1',
    date: '2026-01-01T00:00:00.000Z',
    amountMicrodollars: 20_000_000,
    description: 'Coding plan: MiniMax Token Plan Plus',
    ...overrides,
  };
}

function usageData(windows: readonly CodingPlanQuotaWindow[]) {
  return {
    schemaVersion: 1 as const,
    fetchedAt: '2026-02-01T12:00:00.000Z',
    subscription: {
      id: 'sub-active',
      planId: 'minimax-token-plan-plus' as const,
      planName: 'Token Plan Plus',
      providerId: 'minimax' as const,
      providerName: 'MiniMax',
      windows: [...windows],
    },
  };
}

describe('Coding Plan quota helpers', () => {
  it('flags 10 percent remaining and below as low quota', () => {
    expect(isCodingPlanQuotaLow(10)).toBe(true);
    expect(isCodingPlanQuotaLow(10.01)).toBe(false);
    expect(isCodingPlanQuotaLow(0)).toBe(true);
    expect(isCodingPlanQuotaLow(100)).toBe(false);
  });

  it('computes clamped remaining values and matching ten-segment fill counts', () => {
    expect(getCodingPlanQuotaRemaining(100)).toBe(100);
    expect(getCodingPlanQuotaRemaining(25)).toBe(25);
    expect(getCodingPlanQuotaRemaining(-10)).toBe(0);
    expect(getCodingPlanQuotaRemaining(120)).toBe(100);
    expect(getCodingPlanQuotaFilledSegments(100)).toBe(10);
    expect(getCodingPlanQuotaFilledSegments(82)).toBe(8);
    expect(getCodingPlanQuotaFilledSegments(64)).toBe(6);
    expect(getCodingPlanQuotaFilledSegments(50)).toBe(5);
    expect(getCodingPlanQuotaFilledSegments(4)).toBe(1);
    expect(getCodingPlanQuotaFilledSegments(1)).toBe(1);
    expect(getCodingPlanQuotaFilledSegments(0)).toBe(0);
  });

  it('formats quota windows with locale-aware unit phrases', () => {
    expect(formatCodingPlanQuotaPeriod({ unit: 'hour', value: 5 }, 'en')).toBe('5 hours');
    expect(formatCodingPlanQuotaPeriod({ unit: 'week', value: 1 }, 'en')).toBe('1 week');
    expect(formatCodingPlanQuotaPeriod({ unit: 'hour', value: 5 }, 'ar')).toBe('5 ساعات');
    expect(formatCodingPlanQuotaPeriod({ unit: 'week', value: 1 }, 'ar')).toBe('أسبوع');
  });
});

describe('Coding Plan detail state', () => {
  it('classifies loading, error, empty and ready states', () => {
    expect(
      deriveCodingPlanDetailState({
        isPending: true,
        isError: false,
        subscriptionId: 'sub-active',
        data: undefined,
      })
    ).toEqual({ kind: 'loading' });
    expect(
      deriveCodingPlanDetailState({
        isPending: false,
        isError: true,
        subscriptionId: 'sub-active',
        data: undefined,
      })
    ).toEqual({ kind: 'error' });
    expect(
      deriveCodingPlanDetailState({
        isPending: false,
        isError: false,
        subscriptionId: undefined,
        data: undefined,
      })
    ).toEqual({ kind: 'empty' });
    expect(
      deriveCodingPlanDetailState({
        isPending: false,
        isError: false,
        subscriptionId: '',
        data: undefined,
      })
    ).toEqual({ kind: 'empty' });
  });

  it('keeps a settled subscription and marks it stale after a failed refresh', () => {
    const detail = subscription();
    expect(
      deriveCodingPlanDetailState({
        isPending: false,
        isError: true,
        subscriptionId: 'sub-active',
        data: detail,
      })
    ).toEqual({ kind: 'ready', subscription: detail, stale: true });
  });
});

describe('Coding Plan usage state', () => {
  it('classifies loading, error, empty and windows states', () => {
    expect(
      deriveCodingPlanUsageState({ isPending: true, isError: false, data: undefined })
    ).toEqual({ kind: 'loading' });
    expect(
      deriveCodingPlanUsageState({ isPending: false, isError: true, data: undefined })
    ).toEqual({ kind: 'error' });
    expect(
      deriveCodingPlanUsageState({
        isPending: false,
        isError: false,
        data: usageData([]),
      })
    ).toEqual({ kind: 'empty', stale: false });
    const windows = [quotaWindow()];
    expect(
      deriveCodingPlanUsageState({
        isPending: false,
        isError: true,
        data: usageData(windows),
      })
    ).toEqual({
      kind: 'windows',
      windows,
      fetchedAt: '2026-02-01T12:00:00.000Z',
      stale: true,
    });
  });
});

describe('Coding Plan billing history state', () => {
  it('classifies loading, error, empty and entry pages', () => {
    expect(
      deriveCodingPlanBillingHistoryState({ isPending: true, isError: false, pages: undefined })
    ).toEqual({ kind: 'loading' });
    expect(
      deriveCodingPlanBillingHistoryState({ isPending: false, isError: true, pages: undefined })
    ).toEqual({ kind: 'error' });
    expect(
      deriveCodingPlanBillingHistoryState({
        isPending: false,
        isError: false,
        pages: [{ entries: [], hasMore: false, cursor: null }],
      })
    ).toEqual({ kind: 'empty', stale: false });
    const entry = billingEntry();
    expect(
      deriveCodingPlanBillingHistoryState({
        isPending: false,
        isError: true,
        pages: [
          { entries: [entry], hasMore: true, cursor: '25' },
          { entries: [billingEntry({ id: 'billing-entry-2' })], hasMore: false, cursor: null },
        ],
      })
    ).toEqual({
      kind: 'entries',
      entries: [entry, billingEntry({ id: 'billing-entry-2' })],
      hasMore: false,
      stale: true,
    });
  });
});
