import {
  stripeCustomerDashboardUrl,
  stripeDashboardPrefix,
  stripeDisputeDashboardUrl,
  stripeFingerprintSearchDashboardUrl,
  stripePaymentDashboardUrl,
  stripeSubscriptionDashboardUrl,
  stripeSubscriptionScheduleDashboardUrl,
} from './dashboard-urls';

describe('stripe dashboard URLs', () => {
  it('omits the test prefix outside development', () => {
    const nodeEnv = jest.replaceProperty(process.env, 'NODE_ENV', 'production');

    try {
      expect(stripeDashboardPrefix()).toBe('');
      expect(stripeCustomerDashboardUrl('cus_123')).toBe(
        'https://dashboard.stripe.com/customers/cus_123'
      );
      expect(stripePaymentDashboardUrl('ch_123')).toBe(
        'https://dashboard.stripe.com/payments/ch_123'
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
    } finally {
      nodeEnv.restore();
    }
  });

  it('uses the test prefix and encodes identifiers in development', () => {
    const nodeEnv = jest.replaceProperty(process.env, 'NODE_ENV', 'development');

    try {
      expect(stripeDashboardPrefix()).toBe('test/');
      expect(stripeCustomerDashboardUrl('cus test/id')).toBe(
        'https://dashboard.stripe.com/test/customers/cus%20test%2Fid'
      );
      expect(stripePaymentDashboardUrl('ch test/id')).toBe(
        'https://dashboard.stripe.com/test/payments/ch%20test%2Fid'
      );
      expect(stripeDisputeDashboardUrl('dp test/id')).toBe(
        'https://dashboard.stripe.com/test/disputes/dp%20test%2Fid'
      );
      expect(stripeSubscriptionDashboardUrl('sub test/id')).toBe(
        'https://dashboard.stripe.com/test/subscriptions/sub%20test%2Fid'
      );
      expect(stripeSubscriptionScheduleDashboardUrl('sub_sched test/id')).toBe(
        'https://dashboard.stripe.com/test/subscription_schedules/sub_sched%20test%2Fid'
      );
      expect(stripeFingerprintSearchDashboardUrl('fp test/id')).toBe(
        'https://dashboard.stripe.com/test/search?query=fingerprint%3Afp%20test%2Fid'
      );
    } finally {
      nodeEnv.restore();
    }
  });
});
