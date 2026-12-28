import { describe, expect, it } from 'vitest';

import {
  codingPlanAttentionNoteKey,
  codingPlanBillingDateLabelKey,
  codingPlanQuotaPeriodLabelKey,
  codingPlanStatusLabelKey,
  type CodingPlanSubscription,
  deriveCodingPlansListState,
  formatCodingPlanRemainingPercent,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus,
  getCodingPlanQuotaDepletion,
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

const billingDate = (overrides: Partial<CodingPlanSubscription>) =>
  getCodingPlanBillingDate(subscription(overrides));
const ids = (plans: readonly CodingPlanSubscription[]) => plans.map(plan => plan.id);

describe('getCodingPlanDisplayStatus', () => {
  it('maps statuses and label keys', () => {
    expect(getCodingPlanDisplayStatus(subscription({ cancelAtPeriodEnd: true }))).toBe(
      'pending_cancellation'
    );
    expect(codingPlanStatusLabelKey('pending_cancellation')).toBe(
      'organization.kiloPass.canceling'
    );
    expect(getCodingPlanDisplayStatus(subscription())).toBe('active');
    expect(getCodingPlanDisplayStatus(subscription({ status: 'past_due' }))).toBe('past_due');
    expect(
      getCodingPlanDisplayStatus(subscription({ status: 'canceled', cancelAtPeriodEnd: true }))
    ).toBe('canceled');
    expect(
      getCodingPlanDisplayStatus(subscription({ status: 'past_due', cancelAtPeriodEnd: true }))
    ).toBe('past_due');
    expect(codingPlanStatusLabelKey('past_due')).toBe('kiloPass.statusPastDue');
    expect(codingPlanStatusLabelKey('canceled')).toBe('codingPlans.statusCanceled');
  });
});

describe('getCodingPlanBillingDate', () => {
  it('handles ended plans, cancelling plans, past-due plans and active plans', () => {
    expect(
      billingDate({
        status: 'canceled',
        canceledAt: '2026-01-02T12:00:00.000Z',
        creditRenewalAt: '2026-02-20T12:00:00.000Z',
      })
    ).toEqual({ kind: 'ended', date: '2026-01-02T12:00:00.000Z' });
    expect(billingDate({ status: 'canceled', canceledAt: null })).toEqual({
      kind: 'ended',
      date: '2026-01-31T00:00:00.000Z',
    });
    expect(billingDate({ status: 'canceled', cancelAtPeriodEnd: true, canceledAt: null })).toEqual({
      kind: 'ended',
      date: '2026-01-31T00:00:00.000Z',
    });
    expect(
      billingDate({
        status: 'past_due',
        paymentGraceExpiresAt: '2026-01-15T12:00:00.000Z',
        creditRenewalAt: '2026-02-20T12:00:00.000Z',
      })
    ).toEqual({ kind: 'grace', date: '2026-01-15T12:00:00.000Z' });
    expect(billingDate({ status: 'past_due' })).toEqual({
      kind: 'grace',
      date: '2026-01-31T00:00:00.000Z',
    });
    expect(
      billingDate({ status: 'past_due', cancelAtPeriodEnd: true, paymentGraceExpiresAt: null })
    ).toEqual({ kind: 'grace', date: '2026-01-31T00:00:00.000Z' });
    expect(
      billingDate({
        cancelAtPeriodEnd: true,
        currentPeriodEnd: '2026-01-31T00:00:00.000Z',
        creditRenewalAt: '2026-02-20T12:00:00.000Z',
      })
    ).toEqual({ kind: 'access-ends', date: '2026-01-31T00:00:00.000Z' });
    expect(
      billingDate({
        currentPeriodEnd: '2026-01-31T00:00:00.000Z',
        creditRenewalAt: '2026-02-20T12:00:00.000Z',
      })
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
    const input = [
      subscription({ id: 'sub-active', creditRenewalAt: '2026-02-10T00:00:00.000Z' }),
      subscription({
        id: 'sub-ended-older',
        status: 'canceled',
        canceledAt: '2026-01-03T00:00:00.000Z',
      }),
      subscription({
        id: 'sub-cancelling',
        cancelAtPeriodEnd: true,
        currentPeriodEnd: '2026-02-01T00:00:00.000Z',
      }),
      subscription({
        id: 'sub-ended-newer',
        status: 'canceled',
        canceledAt: '2026-01-08T00:00:00.000Z',
      }),
      subscription({
        id: 'sub-past-due',
        status: 'past_due',
        paymentGraceExpiresAt: '2026-01-20T00:00:00.000Z',
      }),
    ];
    const snapshot = ids(input);
    const groups = partitionCodingPlanSubscriptions(input);
    expect(ids(groups.live)).toEqual(['sub-past-due', 'sub-cancelling', 'sub-active']);
    expect(ids(groups.ended)).toEqual(['sub-ended-newer', 'sub-ended-older']);
    expect(ids(input)).toEqual(snapshot);
  });

  it('orders live plans by status rank before billing date and id', () => {
    const groups = partitionCodingPlanSubscriptions([
      subscription({ id: 'sub-a', creditRenewalAt: '2026-02-01T00:00:00.000Z' }),
      subscription({
        id: 'sub-cancelling',
        cancelAtPeriodEnd: true,
        currentPeriodEnd: '2026-02-15T00:00:00.000Z',
      }),
      subscription({
        id: 'sub-past-due',
        status: 'past_due',
        paymentGraceExpiresAt: '2026-03-01T00:00:00.000Z',
      }),
    ]);
    expect(ids(groups.live)).toEqual(['sub-past-due', 'sub-cancelling', 'sub-a']);
  });

  it('orders and tie-breaks plans deterministically', () => {
    const live = partitionCodingPlanSubscriptions([
      subscription({ id: 'sub-a-date', creditRenewalAt: '2026-02-10T00:00:00.000Z' }),
      subscription({ id: 'sub-z-date', creditRenewalAt: '2026-02-01T00:00:00.000Z' }),
    ]);
    expect(ids(live.live)).toEqual(['sub-z-date', 'sub-a-date']);
    const tiedLive = partitionCodingPlanSubscriptions([
      subscription({ id: 'sub-b', creditRenewalAt: '2026-02-01T00:00:00.000Z' }),
      subscription({ id: 'sub-a', creditRenewalAt: '2026-02-01T00:00:00.000Z' }),
    ]);
    expect(ids(tiedLive.live)).toEqual(['sub-a', 'sub-b']);
    const ended = (id: string, canceledAt: string) =>
      subscription({ id, status: 'canceled', canceledAt });
    const tiedEnded = partitionCodingPlanSubscriptions([
      ended('sub-ended-b', '2026-01-05T00:00:00.000Z'),
      ended('sub-ended-a', '2026-01-05T00:00:00.000Z'),
    ]);
    expect(ids(tiedEnded.ended)).toEqual(['sub-ended-a', 'sub-ended-b']);
    const orderedEnded = partitionCodingPlanSubscriptions([
      ended('sub-ended-a-older', '2026-01-03T00:00:00.000Z'),
      ended('sub-ended-z-newer', '2026-01-08T00:00:00.000Z'),
    ]);
    expect(ids(orderedEnded.ended)).toEqual(['sub-ended-z-newer', 'sub-ended-a-older']);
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
    ).toEqual({ kind: 'rows', live: [active], ended: [ended], stale: false });
  });

  it('keeps settled content stale when a background refetch fails', () => {
    expect(deriveCodingPlansListState({ isPending: false, isError: true, data: [] })).toEqual({
      kind: 'empty',
      stale: true,
    });
    const active = subscription({ id: 'sub-active' });
    expect(deriveCodingPlansListState({ isPending: false, isError: true, data: [active] })).toEqual(
      { kind: 'rows', live: [active], ended: [], stale: true }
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

describe('quota helpers', () => {
  it('treats 10 percent remaining as low and 10.01 percent as not low', () => {
    expect(isCodingPlanQuotaLow(10)).toBe(true);
    expect(isCodingPlanQuotaLow(10.01)).toBe(false);
    expect(isCodingPlanQuotaLow(0)).toBe(true);
  });

  it('clamps quota depletion to [0, 100] for out-of-range boundaries', () => {
    expect(getCodingPlanQuotaDepletion(10)).toBe(90);
    expect(getCodingPlanQuotaDepletion(10.01)).toBeCloseTo(89.99, 5);
    expect(getCodingPlanQuotaDepletion(-5)).toBe(100);
    expect(getCodingPlanQuotaDepletion(120)).toBe(0);
  });

  it('formats remaining percent and maps quota period label keys', () => {
    expect(formatCodingPlanRemainingPercent(10, 'en')).toBe('10%');
    expect(formatCodingPlanRemainingPercent(10.01, 'en')).toBe('10.01%');
    expect(codingPlanQuotaPeriodLabelKey('hour')).toBe('codingPlans.quotaPeriodHour');
    expect(codingPlanQuotaPeriodLabelKey('day')).toBe('codingPlans.quotaPeriodDay');
    expect(codingPlanQuotaPeriodLabelKey('week')).toBe('codingPlans.quotaPeriodWeek');
    expect(codingPlanQuotaPeriodLabelKey('month')).toBe('codingPlans.quotaPeriodMonth');
  });
});
