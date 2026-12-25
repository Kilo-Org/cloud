import { describe, expect, test } from '@jest/globals';
import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';

import type { KiloPassSubscription } from './kiloPassSubscription';
import { deriveKiloPassSubscriptionInfoView } from './kiloPassSubscriptionInfoView';

function buildSubscription(overrides: Partial<KiloPassSubscription> = {}): KiloPassSubscription {
  return {
    tier: KiloPassTier.Tier19,
    cadence: KiloPassCadence.Monthly,
    status: 'active',
    cancelAtPeriodEnd: false,
    currentStreakMonths: 1,
    nextYearlyIssueAt: null,
    nextBillingAt: null,
    nextBonusCreditsUsd: null,
    resumesAt: null,
    ...overrides,
  } as unknown as KiloPassSubscription;
}

describe('deriveKiloPassSubscriptionInfoView cancel action', () => {
  test.each(['active', 'paused', 'past_due'] as const)(
    'offers cancel for a %s subscription that is not pending cancellation',
    status => {
      const view = deriveKiloPassSubscriptionInfoView(buildSubscription({ status }));
      expect(view.actions.cancel).toEqual({ label: 'Cancel subscription' });
    }
  );

  test.each(['canceled', 'unpaid', 'incomplete_expired'] as const)(
    'does not offer cancel for an ended %s subscription',
    status => {
      const view = deriveKiloPassSubscriptionInfoView(buildSubscription({ status }));
      expect(view.actions.cancel).toBeNull();
    }
  );

  test('does not offer cancel when cancellation is already pending', () => {
    const view = deriveKiloPassSubscriptionInfoView(
      buildSubscription({ status: 'active', cancelAtPeriodEnd: true })
    );
    expect(view.actions.cancel).toBeNull();
  });

  test.each(['canceled', 'unpaid', 'incomplete_expired'] as const)(
    'classifies an ended %s subscription as ended even when cancellation is pending',
    status => {
      const view = deriveKiloPassSubscriptionInfoView(
        buildSubscription({ status, cancelAtPeriodEnd: true })
      );
      expect(view.status.kind).toBe('ended');
      expect(view.status.label).toBe('Ended');
      expect(view.pendingCancellation).toBeNull();
    }
  );

  test.each(['past_due', 'incomplete'] as const)(
    'emits the shared payment issue alert for %s subscriptions',
    status => {
      const view = deriveKiloPassSubscriptionInfoView(buildSubscription({ status }));
      expect(view.alerts).toHaveLength(1);
      expect(view.alerts[0]).toMatchObject({ kind: status, variant: 'warning' });
    }
  );
});
