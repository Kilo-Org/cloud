import {
  PAYMENT_METHOD_BADGE_VARIANTS,
  PAYMENT_METHOD_STATUS_DESCRIPTIONS,
  getPaymentMethodBadgeVariant,
  getPaymentMethodStatusDescription,
} from '@/lib/admin-utils';
import {
  PAYMENT_METHOD_STATUS,
  type PaymentMethodStatus,
} from '@kilocode/web-shared/lib/payment-method-status';

const expectedDescriptions: Record<PaymentMethodStatus, string> = {
  'stytch welcome credits': 'User has received all free welcome credits from Stytch approval',
  'has hold': 'User has a novel payment method with a successful hold',
  none: 'User has no payment methods on file',
  'eligible for hold':
    'User has a payment method eligible for free tier credits, but has no hold yet',
  'prev. eligible': 'User previously had a free-tier eligible payment method but removed it',
  'all deleted': 'User had payment methods but all have been removed; none were free-tier eligible',
  'has ineligible':
    'User has active payment methods, but none eligible for free credits (that requires a not-seen-before payment method and successful hold)',
};

const expectedVariants: Record<PaymentMethodStatus, 'default' | 'secondary' | 'outline'> = {
  'stytch welcome credits': 'outline',
  'has hold': 'default',
  none: 'outline',
  'eligible for hold': 'default',
  'prev. eligible': 'secondary',
  'all deleted': 'outline',
  'has ineligible': 'outline',
};

describe('admin-utils payment method status presentation', () => {
  it('defines a description and badge variant for every canonical status', () => {
    for (const status of PAYMENT_METHOD_STATUS) {
      expect(getPaymentMethodStatusDescription(status)).toBe(expectedDescriptions[status]);
      expect(getPaymentMethodBadgeVariant(status)).toBe(expectedVariants[status]);
      expect(PAYMENT_METHOD_STATUS_DESCRIPTIONS[status]).toBe(expectedDescriptions[status]);
      expect(PAYMENT_METHOD_BADGE_VARIANTS[status]).toBe(expectedVariants[status]);
    }
  });

  it('falls back safely for missing or unexpected runtime statuses', () => {
    const unexpectedStatuses = [
      'future status',
      'toString',
      'constructor',
      '__proto__',
      'hasOwnProperty',
    ] as unknown as PaymentMethodStatus[];

    expect(getPaymentMethodStatusDescription()).toBeNull();
    expect(getPaymentMethodBadgeVariant()).toBe('outline');

    for (const status of unexpectedStatuses) {
      expect(getPaymentMethodStatusDescription(status)).toBeNull();
      expect(getPaymentMethodBadgeVariant(status)).toBe('outline');
    }
  });
});
