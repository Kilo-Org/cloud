import { ORGANIZATION_SEAT_PURCHASE_SUBSCRIPTION_STATUSES } from '@kilocode/app-shared/commerce';
import { getStripeStatusLabel } from '@/lib/admin/stripe-subscription-statuses';
import {
  SUBSCRIPTION_STATUS_METADATA,
  formatSubscriptionStatusLabel,
  getSubscriptionStatusMetadata,
  getSubscriptionStatusTone,
  hasSubscriptionStatusMetadata,
} from '@/lib/subscriptions/status-metadata';
import { getSubscriptionStatusConfig } from '@/components/organizations/subscription/subscriptionStatusConfig';

describe('SUBSCRIPTION_STATUS_METADATA', () => {
  it('defines explicit metadata for every seat-purchase subscription status', () => {
    for (const status of ORGANIZATION_SEAT_PURCHASE_SUBSCRIPTION_STATUSES) {
      expect(hasSubscriptionStatusMetadata(status)).toBe(true);
      expect(SUBSCRIPTION_STATUS_METADATA[status].label).toEqual(expect.any(String));
      expect(SUBSCRIPTION_STATUS_METADATA[status].tone).toEqual(expect.any(String));
    }
  });

  it('formats special labels and title-cases multi-underscore fallbacks', () => {
    expect(formatSubscriptionStatusLabel('pending_cancellation')).toBe('Cancellation Pending');
    expect(formatSubscriptionStatusLabel('cancel_at_period_end')).toBe('Cancellation Scheduled');
    expect(formatSubscriptionStatusLabel('pending_payment')).toBe('Awaiting Payment');
    expect(formatSubscriptionStatusLabel('some_multi_word_status')).toBe('Some Multi Word Status');
  });

  it('guards prototype keys for metadata and tone lookups', () => {
    expect(hasSubscriptionStatusMetadata('toString')).toBe(false);
    expect(hasSubscriptionStatusMetadata('constructor')).toBe(false);
    expect(getSubscriptionStatusMetadata('toString')).toBeUndefined();
    expect(getSubscriptionStatusTone('constructor')).toBe('neutral');
    expect(formatSubscriptionStatusLabel('toString')).toBe('ToString');
  });
});

describe('getStripeStatusLabel', () => {
  it('matches formatSubscriptionStatusLabel for all known and unknown statuses', () => {
    for (const status of ORGANIZATION_SEAT_PURCHASE_SUBSCRIPTION_STATUSES) {
      expect(getStripeStatusLabel(status)).toBe(formatSubscriptionStatusLabel(status));
    }
    expect(getStripeStatusLabel('some_unknown_status')).toBe('Some Unknown Status');
  });
});

describe('getSubscriptionStatusConfig', () => {
  it('uses the valid destructive token for canceled icon color', () => {
    expect(getSubscriptionStatusConfig('canceled').color).toBe('text-status-destructive');
  });

  it('resolves non-seat-purchase statuses from semantic tones instead of incomplete', () => {
    const incomplete = getSubscriptionStatusConfig('incomplete');
    expect(getSubscriptionStatusConfig('pending_settlement')).not.toEqual(incomplete);
    expect(getSubscriptionStatusConfig('pending_settlement').color).toBe('text-blue-600');
    expect(getSubscriptionStatusConfig('suspended')).not.toEqual(incomplete);
    expect(getSubscriptionStatusConfig('suspended').color).toBe('text-red-600');
  });
});
