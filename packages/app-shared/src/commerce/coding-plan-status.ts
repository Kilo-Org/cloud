export const CODING_PLAN_SUBSCRIPTION_DISPLAY_STATUSES = [
  'active',
  'pending_cancellation',
  'past_due',
  'canceled',
] as const;

export type CodingPlanSubscriptionDisplayStatus =
  (typeof CODING_PLAN_SUBSCRIPTION_DISPLAY_STATUSES)[number];

export type CodingPlanBillingDateKind = 'ended' | 'grace' | 'access-ends' | 'renews';

export type CodingPlanBillingDate = Readonly<{
  readonly kind: CodingPlanBillingDateKind;
  readonly date: string;
}>;

/** The badge shown for a subscription: an active plan set to cancel reads as cancelling. */
export function getCodingPlanDisplayStatus<TStatus extends string>(subscription: {
  status: TStatus;
  cancelAtPeriodEnd: boolean;
}): TStatus | 'pending_cancellation' {
  if (subscription.status === 'active' && subscription.cancelAtPeriodEnd) {
    return 'pending_cancellation';
  }
  return subscription.status;
}

export function isCodingPlanTerminal(status: string): boolean {
  return status === 'canceled';
}

/**
 * The date the subscription's status sentence refers to: an ended plan reads
 * its cancellation time, a past-due plan its grace deadline, a cancelling plan
 * the period end, and a renewing plan the next credit renewal.
 */
export function getCodingPlanBillingDate(subscription: {
  status: string;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: string;
  creditRenewalAt: string;
  paymentGraceExpiresAt: string | null;
  canceledAt: string | null;
}): CodingPlanBillingDate {
  if (subscription.status === 'canceled') {
    return { kind: 'ended', date: subscription.canceledAt ?? subscription.currentPeriodEnd };
  }
  if (subscription.status === 'past_due') {
    return {
      kind: 'grace',
      date: subscription.paymentGraceExpiresAt ?? subscription.currentPeriodEnd,
    };
  }
  if (subscription.cancelAtPeriodEnd) {
    return { kind: 'access-ends', date: subscription.currentPeriodEnd };
  }
  return { kind: 'renews', date: subscription.creditRenewalAt };
}
