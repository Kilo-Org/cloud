import { describe, expect, it } from '@jest/globals';
import {
  STRIPE_SUBSCRIPTION_STATUS_VALUES,
  type StripeSubscriptionStatusValue,
} from '@kilocode/app-shared/commerce';
import { getSubscriptionStatusConfig } from './subscriptionStatusConfig';

const EXPECTED_CANONICAL_STATUSES: readonly StripeSubscriptionStatusValue[] = [
  'active',
  'past_due',
  'canceled',
  'ended',
  'incomplete',
  'incomplete_expired',
  'trialing',
  'unpaid',
  'paused',
];

describe('Stripe subscription status catalog', () => {
  it('keeps the canonical membership exact', () => {
    expect([...STRIPE_SUBSCRIPTION_STATUS_VALUES]).toEqual(EXPECTED_CANONICAL_STATUSES);
  });

  it.each(['trialing', 'paused', 'ended'] as const)(
    'gives %s a dedicated non-incomplete configuration',
    status => {
      const config = getSubscriptionStatusConfig(status);
      expect(config).not.toEqual(getSubscriptionStatusConfig('incomplete'));
      expect(config).not.toEqual(getSubscriptionStatusConfig('unknown_status'));
    }
  );

  it('uses distinct styling for trialing, paused, and ended', () => {
    const styles = (['trialing', 'paused', 'ended'] as const).map(status => {
      const config = getSubscriptionStatusConfig(status);
      return `${config.color}|${config.borderColor}`;
    });
    expect(new Set(styles).size).toBe(3);
  });

  it('falls back to a neutral configuration for unknown statuses', () => {
    const unknown = getSubscriptionStatusConfig('not_a_provider_status');
    expect(unknown).toEqual(getSubscriptionStatusConfig('another_unknown'));
    expect(unknown).not.toEqual(getSubscriptionStatusConfig('incomplete'));
    expect(getSubscriptionStatusConfig('constructor')).toEqual(unknown);
  });
});
