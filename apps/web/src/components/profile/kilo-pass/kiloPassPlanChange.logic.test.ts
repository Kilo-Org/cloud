import { describe, expect, it } from '@jest/globals';

import { getKiloPassPlanChangeBlockedReason } from '@/lib/kilo-pass/plan-change';
import { getPlanChangeBlockedReason } from './kiloPassPlanChange.logic';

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

  it.each([
    'paused',
    'past_due',
    'incomplete',
    'trialing',
    'canceled',
    'unpaid',
    'incomplete_expired',
  ])(
    'blocks a non-active %s subscription with the same message regardless of cancellation',
    status => {
      const reason = getKiloPassPlanChangeBlockedReason({ status, cancelAtPeriodEnd: false });
      expect(reason).toBe(
        'Your Kilo Pass subscription is not active. Only active subscriptions can change plans.'
      );
      expect(getKiloPassPlanChangeBlockedReason({ status, cancelAtPeriodEnd: true })).toBe(reason);
    }
  );

  it('keeps the existing client entrypoint re-exporting the canonical helper', () => {
    expect(getPlanChangeBlockedReason).toBe(getKiloPassPlanChangeBlockedReason);
  });
});
