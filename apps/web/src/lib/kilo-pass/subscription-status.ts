import { isKiloPassSubscriptionEndedStatus } from '@kilocode/app-shared/commerce';

export type KiloPassSubscriptionStatusKind =
  | 'ended'
  | 'pending_cancellation'
  | 'active'
  | 'trialing'
  | 'past_due'
  | 'incomplete'
  | 'paused'
  | 'unknown';

type SubscriptionStatusInput = {
  status: string;
  cancelAtPeriodEnd: boolean;
};

/**
 * Single canonical Kilo Pass subscription status classifier. Ended statuses
 * take precedence over cancelAtPeriodEnd so ended subscriptions are never
 * classified as pending cancellation.
 */
export function classifyKiloPassSubscriptionStatus(
  subscription: SubscriptionStatusInput
): KiloPassSubscriptionStatusKind {
  if (isKiloPassSubscriptionEndedStatus(subscription.status)) {
    return 'ended';
  }

  if (subscription.cancelAtPeriodEnd) {
    return 'pending_cancellation';
  }

  switch (subscription.status) {
    case 'active':
      return 'active';
    case 'trialing':
      return 'trialing';
    case 'past_due':
      return 'past_due';
    case 'incomplete':
      return 'incomplete';
    case 'paused':
      return 'paused';
    default:
      return 'unknown';
  }
}

export const KILO_PASS_PAYMENT_ISSUE_ALERTS = {
  past_due: {
    title: 'Payment problem',
    description:
      "We couldn't process your latest Kilo Pass payment. Update your payment method in Stripe to keep your subscription active.",
  },
  incomplete: {
    title: 'Payment incomplete',
    description:
      "Your Kilo Pass subscription was created, but the payment wasn't completed. Finish payment in Stripe to activate your subscription.",
  },
} as const;
