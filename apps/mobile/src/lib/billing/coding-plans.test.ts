import { describe, expect, it } from 'vitest';

import {
  canCancelCodingPlan,
  codingPlanAttentionNoteKey,
  codingPlanBillingDateLabelKey,
  codingPlanStatusLabelKey,
  type CodingPlanSubscription,
  deriveCodingPlanDetailState,
  deriveCodingPlansListState,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus,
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
    expect(
      getCodingPlanDisplayStatus(subscription({ status: 'past_due', cancelAtPeriodEnd: true }))
    ).toBe('past_due');
  });
});

describe('getCodingPlanBillingDate', () => {
  it('uses the cancellation time, or the period end when it is absent, for ended plans', () => {
    const base = { status: 'canceled' as const, cancelAtPeriodEnd: true };
    for (const [canceledAt, date] of [
      ['2026-01-02T12:00:00.000Z', '2026-01-02T12:00:00.000Z'],
      [null, '2026-01-31T00:00:00.000Z'],
    ] as const) {
      expect(getCodingPlanBillingDate(subscription({ ...base, canceledAt }))).toEqual({
        kind: 'ended',
        date,
      });
    }
  });

  it('uses the grace deadline for past-due plans and prefers it over cancelAtPeriodEnd', () => {
    const base = { status: 'past_due' as const, cancelAtPeriodEnd: true };
    for (const [paymentGraceExpiresAt, date] of [
      ['2026-01-15T12:00:00.000Z', '2026-01-15T12:00:00.000Z'],
      [null, '2026-01-31T00:00:00.000Z'],
    ] as const) {
      expect(getCodingPlanBillingDate(subscription({ ...base, paymentGraceExpiresAt }))).toEqual({
        kind: 'grace',
        date,
      });
    }
  });

  it('uses the period end for cancelling plans, and labels every billing date kind', () => {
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

  it('orders live plans sharing a status by billing date ascending', () => {
    const groups = partitionCodingPlanSubscriptions([
      subscription({ id: 'sub-later', creditRenewalAt: '2026-02-20T00:00:00.000Z' }),
      subscription({ id: 'sub-earlier', creditRenewalAt: '2026-02-10T00:00:00.000Z' }),
    ]);
    expect(groups.live.map(item => item.id)).toEqual(['sub-earlier', 'sub-later']);
  });

  it('tie-breaks live and ended plans sharing a status and date by id ascending', () => {
    const renewal = '2026-02-01T00:00:00.000Z';
    const live = partitionCodingPlanSubscriptions([
      subscription({ id: 'sub-b', creditRenewalAt: renewal }),
      subscription({ id: 'sub-a', creditRenewalAt: renewal }),
    ]);
    expect(live.live.map(item => item.id)).toEqual(['sub-a', 'sub-b']);

    const cancelling = subscription({
      id: 'sub-cancelling',
      cancelAtPeriodEnd: true,
      currentPeriodEnd: '2026-02-15T00:00:00.000Z',
    });
    const pastDue = partitionCodingPlanSubscriptions([
      subscription({
        id: 'sub-past-due',
        status: 'past_due',
        paymentGraceExpiresAt: '2026-03-01T00:00:00.000Z',
      }),
      cancelling,
    ]);
    expect(pastDue.live.map(item => item.id)).toEqual(['sub-past-due', 'sub-cancelling']);

    const ended = partitionCodingPlanSubscriptions([
      subscription({
        id: 'sub-ended-2',
        status: 'canceled',
        canceledAt: '2026-01-05T00:00:00.000Z',
      }),
      subscription({
        id: 'sub-ended-1',
        status: 'canceled',
        canceledAt: '2026-01-05T00:00:00.000Z',
      }),
    ]);
    expect(ended.ended.map(item => item.id)).toEqual(['sub-ended-1', 'sub-ended-2']);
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

  it('keeps retained content stale when a background refetch fails', () => {
    expect(deriveCodingPlansListState({ isPending: false, isError: true, data: [] })).toEqual({
      kind: 'empty',
      stale: true,
    });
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

describe('canCancelCodingPlan', () => {
  it('offers cancel only for active plans not already set to cancel', () => {
    expect(canCancelCodingPlan({ status: 'active', cancelAtPeriodEnd: false })).toBe(true);
    expect(canCancelCodingPlan({ status: 'active', cancelAtPeriodEnd: true })).toBe(false);
    expect(canCancelCodingPlan({ status: 'past_due', cancelAtPeriodEnd: false })).toBe(false);
    expect(canCancelCodingPlan({ status: 'canceled', cancelAtPeriodEnd: false })).toBe(false);
  });
});

describe('deriveCodingPlanDetailState', () => {
  it('classifies loading, error, empty and ready states', () => {
    expect(
      deriveCodingPlanDetailState({ isPending: true, isError: false, data: undefined })
    ).toEqual({ kind: 'loading' });
    expect(
      deriveCodingPlanDetailState({ isPending: false, isError: true, data: undefined })
    ).toEqual({ kind: 'error' });
    expect(deriveCodingPlanDetailState({ isPending: false, isError: false, data: null })).toEqual({
      kind: 'empty',
    });

    const active = subscription({ id: 'sub-active' });
    expect(deriveCodingPlanDetailState({ isPending: false, isError: false, data: active })).toEqual(
      { kind: 'ready', subscription: active }
    );
  });

  it('keeps a settled subscription ready when a background refetch fails', () => {
    const active = subscription({ id: 'sub-active' });
    expect(deriveCodingPlanDetailState({ isPending: false, isError: true, data: active })).toEqual({
      kind: 'ready',
      subscription: active,
    });
  });
});
