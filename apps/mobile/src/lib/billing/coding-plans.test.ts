import { describe, expect, it } from 'vitest';

import {
  codingPlanAttentionNoteKey,
  codingPlanBillingDateLabelKey,
  codingPlanStatusLabelKey,
  type CodingPlanSubscription,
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
  });

  it('keeps past_due over cancelAtPeriodEnd', () => {
    expect(
      getCodingPlanDisplayStatus(subscription({ status: 'past_due', cancelAtPeriodEnd: true }))
    ).toBe('past_due');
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
    expect(
      getCodingPlanBillingDate(
        subscription({
          status: 'canceled',
          cancelAtPeriodEnd: true,
          canceledAt: '2026-01-02T12:00:00.000Z',
          currentPeriodEnd: '2026-01-31T00:00:00.000Z',
        })
      )
    ).toEqual({ kind: 'ended', date: '2026-01-02T12:00:00.000Z' });
    expect(
      getCodingPlanBillingDate(
        subscription({
          status: 'canceled',
          cancelAtPeriodEnd: true,
          canceledAt: null,
          currentPeriodEnd: '2026-01-31T00:00:00.000Z',
        })
      )
    ).toEqual({ kind: 'ended', date: '2026-01-31T00:00:00.000Z' });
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
    expect(
      getCodingPlanBillingDate(
        subscription({
          status: 'past_due',
          cancelAtPeriodEnd: true,
          paymentGraceExpiresAt: '2026-01-15T12:00:00.000Z',
          currentPeriodEnd: '2026-01-31T00:00:00.000Z',
        })
      )
    ).toEqual({ kind: 'grace', date: '2026-01-15T12:00:00.000Z' });
    expect(
      getCodingPlanBillingDate(
        subscription({
          status: 'past_due',
          cancelAtPeriodEnd: true,
          paymentGraceExpiresAt: null,
          currentPeriodEnd: '2026-01-31T00:00:00.000Z',
        })
      )
    ).toEqual({ kind: 'grace', date: '2026-01-31T00:00:00.000Z' });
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
    const older = subscription({
      id: 'sub-ended-a-older',
      status: 'canceled',
      canceledAt: '2026-01-03T00:00:00.000Z',
    });
    const newer = subscription({
      id: 'sub-ended-z-newer',
      status: 'canceled',
      canceledAt: '2026-01-08T00:00:00.000Z',
    });

    const groups = partitionCodingPlanSubscriptions([older, newer]);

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
