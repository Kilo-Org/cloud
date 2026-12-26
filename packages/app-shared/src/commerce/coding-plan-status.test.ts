import { describe, expect, it } from 'vitest';

import {
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus,
  isCodingPlanTerminal,
} from './coding-plan-status';

const base = {
  status: 'active',
  cancelAtPeriodEnd: false,
  currentPeriodEnd: '2026-01-31T00:00:00.000Z',
  creditRenewalAt: '2026-02-20T12:00:00.000Z',
  paymentGraceExpiresAt: null,
  canceledAt: null,
};

describe('getCodingPlanDisplayStatus', () => {
  it('maps active plans set to cancel to pending_cancellation', () => {
    expect(getCodingPlanDisplayStatus({ ...base, cancelAtPeriodEnd: true })).toBe(
      'pending_cancellation'
    );
  });

  it('keeps past_due and canceled over cancelAtPeriodEnd', () => {
    expect(
      getCodingPlanDisplayStatus({
        ...base,
        status: 'past_due',
        cancelAtPeriodEnd: true,
      })
    ).toBe('past_due');
    expect(
      getCodingPlanDisplayStatus({
        ...base,
        status: 'canceled',
        cancelAtPeriodEnd: true,
      })
    ).toBe('canceled');
  });
});

describe('isCodingPlanTerminal', () => {
  it('only treats canceled as terminal', () => {
    for (const status of ['active', 'pending_cancellation', 'past_due']) {
      expect(isCodingPlanTerminal(status)).toBe(false);
    }
    expect(isCodingPlanTerminal('canceled')).toBe(true);
  });
});

describe('getCodingPlanBillingDate', () => {
  it('uses canceledAt, falling back to currentPeriodEnd, for canceled plans', () => {
    expect(
      getCodingPlanBillingDate({
        ...base,
        status: 'canceled',
        canceledAt: '2026-01-02T12:00:00.000Z',
      })
    ).toEqual({ kind: 'ended', date: '2026-01-02T12:00:00.000Z' });
    expect(getCodingPlanBillingDate({ ...base, status: 'canceled' })).toEqual({
      kind: 'ended',
      date: base.currentPeriodEnd,
    });
  });

  it('prefers canceled and past_due over cancelAtPeriodEnd', () => {
    expect(
      getCodingPlanBillingDate({
        ...base,
        status: 'canceled',
        cancelAtPeriodEnd: true,
        canceledAt: '2026-01-02T12:00:00.000Z',
      })
    ).toEqual({ kind: 'ended', date: '2026-01-02T12:00:00.000Z' });
    expect(
      getCodingPlanBillingDate({
        ...base,
        status: 'past_due',
        cancelAtPeriodEnd: true,
        paymentGraceExpiresAt: '2026-01-15T12:00:00.000Z',
      })
    ).toEqual({ kind: 'grace', date: '2026-01-15T12:00:00.000Z' });
    expect(
      getCodingPlanBillingDate({
        ...base,
        status: 'past_due',
        cancelAtPeriodEnd: true,
      })
    ).toEqual({ kind: 'grace', date: base.currentPeriodEnd });
  });

  it('uses currentPeriodEnd when cancelling and creditRenewalAt otherwise', () => {
    expect(getCodingPlanBillingDate({ ...base, cancelAtPeriodEnd: true })).toEqual({
      kind: 'access-ends',
      date: base.currentPeriodEnd,
    });
    expect(getCodingPlanBillingDate(base)).toEqual({
      kind: 'renews',
      date: base.creditRenewalAt,
    });
  });
});
