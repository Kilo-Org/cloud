import { describe, expect, it } from '@jest/globals';

import { getKiloPassPlanChangeBlockedReason } from '@/lib/kilo-pass/plan-change-eligibility';

describe('getKiloPassPlanChangeBlockedReason', () => {
  it('asks the user to resume an active subscription that is pending cancellation', () => {
    expect(
      getKiloPassPlanChangeBlockedReason({ status: 'active', cancelAtPeriodEnd: true })
    ).toContain('Resume your subscription');
  });

  it('has no reason for an active subscription that is not cancelling', () => {
    expect(
      getKiloPassPlanChangeBlockedReason({ status: 'active', cancelAtPeriodEnd: false })
    ).toBeNull();
  });

  it('blocks non-active subscriptions even when cancellation is not pending', () => {
    expect(
      getKiloPassPlanChangeBlockedReason({ status: 'past_due', cancelAtPeriodEnd: false })
    ).toBe('Kilo Pass subscription is not active (status=past_due).');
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
      expect(getKiloPassPlanChangeBlockedReason({ status, cancelAtPeriodEnd })).toBe(
        `Kilo Pass subscription is not active (status=${status}).`
      );
    }
  });
});
