import type Stripe from 'stripe';
import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { SubscriptionItemWithPeriod, SubscriptionWithPeriod } from './types';

// Module-level formatting functions
export const formatDate = (timestamp: number) => {
  return new Date(timestamp * 1000).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
};

export const formatCurrency = (amount: number) => {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
  }).format(amount / 100); // Stripe amounts are in cents
};

/** True for roles that may manage billing (owner or billing_manager). */
export const canManageBilling = canManageOrganizationBilling;

/** Find the paid seat item in a subscription (unit_amount > 0). */
export function findPaidSeatItem(
  items: Stripe.SubscriptionItem[],
  paidSeatItemId?: string | null
): Stripe.SubscriptionItem | undefined {
  if (paidSeatItemId) {
    const bound = items.find(
      item => item.id === paidSeatItemId && (item.price?.unit_amount ?? 0) > 0
    );
    if (bound) return bound;
  }
  return items.find(item => (item.price?.unit_amount ?? 0) > 0);
}

/**
 * Paid seat quantity derived from the paid seat item. Other paid items (such
 * as a Kilo Pass add-on) must not inflate the seat count.
 */
export function paidSeatQuantity(
  items: Stripe.SubscriptionItem[],
  paidSeatItemId?: string | null
): number {
  const paidSeatItem = findPaidSeatItem(items, paidSeatItemId);
  if (!paidSeatItem) return 0;
  const seatProductId = paidSeatItem.price?.product;
  if (typeof seatProductId !== 'string' || seatProductId.trim() === '') {
    return paidSeatItem.quantity ?? 0;
  }
  return items
    .filter(item => (item.price?.unit_amount ?? 0) > 0 && item.price?.product === seatProductId)
    .reduce((total, item) => total + (item.quantity ?? 0), 0);
}

/** True when a subscription schedule is active or not yet started. */
export function hasActiveSubscriptionSchedule(
  schedule: SubscriptionWithPeriod['schedule']
): boolean {
  return (
    schedule != null &&
    typeof schedule !== 'string' &&
    (schedule.status === 'active' || schedule.status === 'not_started')
  );
}

export type PendingCycleChange = {
  targetCycleName: string;
  effectiveDate: string;
  description: string | null;
  targetInterval: string;
};

export function detectPendingCycleChange(
  subscription: SubscriptionWithPeriod,
  currentBillingInterval: string | undefined
): PendingCycleChange | null {
  const schedule = subscription.schedule;
  if (!schedule || typeof schedule === 'string') return null;
  if (!hasActiveSubscriptionSchedule(schedule)) return null;

  const phase2 = schedule.phases?.[1];
  if (!phase2?.items?.length) return null;

  const currentPriceIds = new Set(subscription.items.data.map(item => item.price?.id));
  const phase2PriceIds = phase2.items.map(item =>
    typeof item.price === 'string' ? item.price : item.price?.id
  );

  const hasChangedPrice = phase2PriceIds.some(id => id && !currentPriceIds.has(id));
  if (!hasChangedPrice) return null;

  const targetCycleName = currentBillingInterval === 'month' ? 'Annual' : 'Monthly';
  const effectiveDate = formatDate(phase2.start_date);
  const isUpgradeToAnnual = currentBillingInterval === 'month';
  const description = isUpgradeToAnnual
    ? 'No charges or proration until the switch takes effect.'
    : null;
  const targetInterval = currentBillingInterval === 'month' ? 'year' : 'month';

  return { targetCycleName, effectiveDate, description, targetInterval };
}

export type SubscriptionBillingState = {
  willCancelAtPeriodEnd: boolean;
  ended: boolean;
  currentPeriodEnd: number | undefined;
  currentBillingInterval: string | undefined;
  isMonthly: boolean;
  subscriptionQuantity: number;
  billingAccess: boolean;
  canCancelSubscription: boolean;
  canStopCancellation: boolean;
  canChangeSeatCount: boolean;
  hasActiveSchedule: boolean;
  canChangeBillingCycle: boolean;
  pendingCycleChange: PendingCycleChange | null;
  effectiveDateLabel: string | null;
};

/**
 * Single source of truth for subscription billing state shared by the overview
 * card and quick actions.
 */
export function deriveSubscriptionBillingState(
  subscription: SubscriptionWithPeriod,
  userRole: OrganizationRole,
  paidSeatItemId?: string | null
): SubscriptionBillingState {
  const items = subscription.items?.data ?? [];
  const firstItem = items[0] as SubscriptionItemWithPeriod | undefined;

  const currentPeriodEnd = firstItem?.current_period_end || subscription.current_period_end;

  // Prefer the paid seat item so free promotional items with a different
  // cadence do not drive billing interval display.
  const currentBillingInterval = (findPaidSeatItem(items, paidSeatItemId) ?? items[0])?.price
    ?.recurring?.interval;

  const willCancelAtPeriodEnd = Boolean(
    subscription.cancel_at || subscription.cancel_at_period_end
  );
  const billingAccess = canManageBilling(userRole);
  const canCancelSubscription =
    billingAccess && subscription.status === 'active' && !willCancelAtPeriodEnd;
  const canStopCancellation =
    billingAccess && subscription.status === 'active' && willCancelAtPeriodEnd;
  const hasActiveSchedule = hasActiveSubscriptionSchedule(subscription.schedule);

  return {
    willCancelAtPeriodEnd,
    ended: Boolean(subscription.ended_at),
    currentPeriodEnd,
    currentBillingInterval,
    isMonthly: currentBillingInterval === 'month',
    subscriptionQuantity: paidSeatQuantity(items, paidSeatItemId),
    billingAccess,
    canCancelSubscription,
    canStopCancellation,
    canChangeSeatCount: billingAccess && subscription.status === 'active',
    hasActiveSchedule,
    canChangeBillingCycle: canCancelSubscription && !hasActiveSchedule,
    pendingCycleChange: detectPendingCycleChange(subscription, currentBillingInterval),
    effectiveDateLabel: currentPeriodEnd ? formatDate(currentPeriodEnd) : null,
  };
}
