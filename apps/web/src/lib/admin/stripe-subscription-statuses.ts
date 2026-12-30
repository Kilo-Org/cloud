// Metadata for Stripe subscription statuses surfaced in the admin
// organizations table. Used to (a) populate the Stripe Status filter dropdown,
// (b) render the per-row status badge, and (c) constrain the admin list router
// input so the three layers cannot drift independently.
import {
  ORGANIZATION_SEAT_PURCHASE_SUBSCRIPTION_STATUSES,
  type KnownOrganizationSeatPurchaseSubscriptionStatus,
} from '@kilocode/app-shared/commerce';
import { formatSubscriptionStatusLabel } from '@/lib/subscriptions/status-metadata';

type AdminStripeSubscriptionStatus = KnownOrganizationSeatPurchaseSubscriptionStatus;

const STRIPE_SUBSCRIPTION_STATUS_STYLES = {
  active: 'bg-green-100 text-green-800',
  past_due: 'bg-yellow-100 text-yellow-800',
  canceled: 'bg-red-100 text-red-800',
  incomplete: 'bg-orange-100 text-orange-800',
  incomplete_expired: 'bg-red-100 text-red-700',
  trialing: 'bg-blue-100 text-blue-800',
  unpaid: 'bg-red-100 text-red-800',
  paused: 'bg-purple-100 text-purple-800',
  ended: 'bg-gray-100 text-gray-700',
} as const satisfies Record<AdminStripeSubscriptionStatus, string>;

export const STRIPE_SUBSCRIPTION_STATUSES = ORGANIZATION_SEAT_PURCHASE_SUBSCRIPTION_STATUSES.map(
  value => ({
    value,
    label: formatSubscriptionStatusLabel(value),
    style: STRIPE_SUBSCRIPTION_STATUS_STYLES[value],
  })
) as readonly {
  readonly value: AdminStripeSubscriptionStatus;
  readonly label: string;
  readonly style: string;
}[];

export type StripeSubscriptionStatusValue = (typeof STRIPE_SUBSCRIPTION_STATUSES)[number]['value'];

export const STRIPE_SUBSCRIPTION_STATUS_VALUES = STRIPE_SUBSCRIPTION_STATUSES.map(
  s => s.value
) as readonly StripeSubscriptionStatusValue[];

const stripeStatusByValue = new Map<string, (typeof STRIPE_SUBSCRIPTION_STATUSES)[number]>(
  STRIPE_SUBSCRIPTION_STATUSES.map(s => [s.value, s])
);

export function getStripeStatusLabel(value: string): string {
  return formatSubscriptionStatusLabel(value);
}

export function getStripeStatusStyle(value: string): string {
  return stripeStatusByValue.get(value)?.style ?? 'bg-gray-100 text-gray-700';
}
