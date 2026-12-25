import { describe, expect, test } from '@jest/globals';
import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';

import type { KiloPassSubscription } from './kiloPassSubscription';
import {
  deriveKiloPassSubscriptionInfoView,
  getKiloPassSubscriptionPaymentAlert,
  getKiloPassSubscriptionStatusView,
} from './kiloPassSubscriptionInfoView';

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
});

describe('getKiloPassSubscriptionStatusView', () => {
  test.each(['canceled', 'unpaid', 'incomplete_expired'] as const)(
    'classifies %s as ended',
    status => {
      expect(getKiloPassSubscriptionStatusView({ status, cancelAtPeriodEnd: false }).kind).toBe(
        'ended'
      );
    }
  );

  test('classifies past_due and incomplete with payment alerts', () => {
    const pastDue = getKiloPassSubscriptionStatusView({
      status: 'past_due',
      cancelAtPeriodEnd: false,
    });
    const incomplete = getKiloPassSubscriptionStatusView({
      status: 'incomplete',
      cancelAtPeriodEnd: false,
    });

    expect(getKiloPassSubscriptionPaymentAlert(pastDue)?.title).toBe('Payment problem');
    expect(getKiloPassSubscriptionPaymentAlert(incomplete)?.title).toBe('Payment incomplete');
  });
});
