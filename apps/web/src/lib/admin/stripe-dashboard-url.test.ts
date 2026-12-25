import { afterEach, describe, expect, it } from '@jest/globals';
import {
  stripeCustomerDashboardUrl,
  stripeDisputeDashboardUrl,
  stripeFingerprintSearchDashboardUrl,
  stripePaymentDashboardUrl,
  stripeSubscriptionDashboardUrl,
  stripeSubscriptionScheduleDashboardUrl,
} from './stripe-dashboard-url';

const originalNodeEnv = process.env.NODE_ENV;

function setNodeEnv(value: string) {
  Object.defineProperty(process.env, 'NODE_ENV', { value, configurable: true, writable: true });
}

afterEach(() => {
  setNodeEnv(originalNodeEnv ?? 'test');
});

describe('stripe-dashboard-url', () => {
  it('builds production dashboard URLs without a test prefix', () => {
    setNodeEnv('production');
    expect(stripeCustomerDashboardUrl('cus_123')).toBe(
      'https://dashboard.stripe.com/customers/cus_123'
    );
    expect(stripePaymentDashboardUrl('pay_123')).toBe(
      'https://dashboard.stripe.com/payments/pay_123'
    );
    expect(stripeDisputeDashboardUrl('dp_123')).toBe(
      'https://dashboard.stripe.com/disputes/dp_123'
    );
    expect(stripeSubscriptionDashboardUrl('sub_123')).toBe(
      'https://dashboard.stripe.com/subscriptions/sub_123'
    );
    expect(stripeSubscriptionScheduleDashboardUrl('sub_sched_123')).toBe(
      'https://dashboard.stripe.com/subscription_schedules/sub_sched_123'
    );
    expect(stripeFingerprintSearchDashboardUrl('fp_123')).toBe(
      'https://dashboard.stripe.com/search?query=fingerprint%3Afp_123'
    );
  });

  it('applies the test prefix uniformly in development', () => {
    setNodeEnv('development');
    expect(stripeCustomerDashboardUrl('cus_123')).toBe(
      'https://dashboard.stripe.com/test/customers/cus_123'
    );
    expect(stripePaymentDashboardUrl('pay_123')).toBe(
      'https://dashboard.stripe.com/test/payments/pay_123'
    );
    expect(stripeDisputeDashboardUrl('dp_123')).toBe(
      'https://dashboard.stripe.com/test/disputes/dp_123'
    );
    expect(stripeSubscriptionDashboardUrl('sub_123')).toBe(
      'https://dashboard.stripe.com/test/subscriptions/sub_123'
    );
    expect(stripeSubscriptionScheduleDashboardUrl('sub_sched_123')).toBe(
      'https://dashboard.stripe.com/test/subscription_schedules/sub_sched_123'
    );
    expect(stripeFingerprintSearchDashboardUrl('fp_123')).toBe(
      'https://dashboard.stripe.com/test/search?query=fingerprint%3Afp_123'
    );
  });

  it('URL-encodes interpolated identifiers and search queries', () => {
    setNodeEnv('production');
    expect(stripeCustomerDashboardUrl('cus/a b?c')).toBe(
      'https://dashboard.stripe.com/customers/cus%2Fa%20b%3Fc'
    );
    expect(stripePaymentDashboardUrl('pay/a?b')).toBe(
      'https://dashboard.stripe.com/payments/pay%2Fa%3Fb'
    );
    expect(stripeDisputeDashboardUrl('dp/a b')).toBe(
      'https://dashboard.stripe.com/disputes/dp%2Fa%20b'
    );
    expect(stripeSubscriptionDashboardUrl('sub/a?b')).toBe(
      'https://dashboard.stripe.com/subscriptions/sub%2Fa%3Fb'
    );
    expect(stripeSubscriptionScheduleDashboardUrl('sched/a b')).toBe(
      'https://dashboard.stripe.com/subscription_schedules/sched%2Fa%20b'
    );
    expect(stripeFingerprintSearchDashboardUrl('fp/a b')).toBe(
      'https://dashboard.stripe.com/search?query=fingerprint%3Afp%2Fa%20b'
    );
  });
});
