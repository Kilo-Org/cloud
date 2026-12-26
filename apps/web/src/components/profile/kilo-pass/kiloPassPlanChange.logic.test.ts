import { describe, expect, it } from '@jest/globals';

import { getPlanChangeBlockedReason } from './kiloPassPlanChange.logic';

describe('getPlanChangeBlockedReason', () => {
  it('asks the user to resume an active subscription that is pending cancellation', () => {
    expect(getPlanChangeBlockedReason({ status: 'active', cancelAtPeriodEnd: true })).toContain(
      'Resume your subscription'
    );
  });

  it('has no reason for an active subscription that is not cancelling', () => {
    expect(getPlanChangeBlockedReason({ status: 'active', cancelAtPeriodEnd: false })).toBeNull();
  });

  it('blocks non-active subscriptions even when cancellation is not pending', () => {
    expect(getPlanChangeBlockedReason({ status: 'past_due', cancelAtPeriodEnd: false })).toBe(
      'Kilo Pass subscription is not active (status=past_due).'
    );
  });

  it.each([
    'past_due',
    'paused',
    'canceled',
    'unpaid',
    'incomplete_expired',
    'trialing',
    'incomplete',
  ] as const)('blocks a %s subscription with the server-compatible status reason', status => {
    for (const cancelAtPeriodEnd of [false, true]) {
      expect(getPlanChangeBlockedReason({ status, cancelAtPeriodEnd })).toBe(
        `Kilo Pass subscription is not active (status=${status}).`
      );
    }
  });
});
