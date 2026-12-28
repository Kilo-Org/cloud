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

describe('deriveKiloPassSubscriptionInfoView payment alerts', () => {
  test('includes the exact past_due payment alert', () => {
    const view = deriveKiloPassSubscriptionInfoView(buildSubscription({ status: 'past_due' }));

    expect(view.alerts).toEqual([
      {
        kind: 'past_due',
        variant: 'warning',
        title: 'Payment problem',
        description:
          "We couldn't process your latest Kilo Pass payment. Update your payment method in Stripe to keep your subscription active.",
      },
    ]);
  });

  test('includes the exact incomplete payment alert', () => {
    const view = deriveKiloPassSubscriptionInfoView(buildSubscription({ status: 'incomplete' }));

    expect(view.alerts).toEqual([
      {
        kind: 'incomplete',
        variant: 'warning',
        title: 'Payment incomplete',
        description:
          "Your Kilo Pass subscription was created, but the payment wasn't completed. Finish payment in Stripe to activate your subscription.",
      },
    ]);
  });

  test.each(['active', 'trialing', 'canceled', 'unpaid', 'incomplete_expired'] as const)(
    'does not emit a payment alert for a %s subscription',
    status => {
      const view = deriveKiloPassSubscriptionInfoView(buildSubscription({ status }));

      expect(view.alerts).toEqual([]);
    }
  );

  test.each(['past_due', 'incomplete'] as const)(
    'does not emit a payment alert for a %s subscription pending cancellation',
    status => {
      const view = deriveKiloPassSubscriptionInfoView(
        buildSubscription({ status, cancelAtPeriodEnd: true })
      );

      expect(view.alerts).toEqual([]);
    }
  );

  test('does not emit a payment alert for a paused subscription', () => {
    const view = deriveKiloPassSubscriptionInfoView(buildSubscription({ status: 'paused' }));

    expect(view.alerts.map(alert => alert.kind)).toEqual(['paused']);
  });
});
