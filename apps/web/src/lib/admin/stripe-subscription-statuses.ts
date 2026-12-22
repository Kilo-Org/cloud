// Metadata for Stripe subscription statuses surfaced in the admin
// organizations table. Used to (a) populate the Stripe Status filter dropdown,
// (b) render the per-row status badge, and (c) constrain the admin list router
// input so the three layers cannot drift independently.
import {
  STRIPE_SUBSCRIPTION_STATUSES as CANONICAL_STRIPE_SUBSCRIPTION_STATUSES,
  type StripeSubscriptionStatus,
} from '@kilocode/app-shared/commerce';

type AdminStripeSubscriptionStatus = StripeSubscriptionStatus | 'ended';

const STRIPE_SUBSCRIPTION_STATUS_METADATA = {
  active: { label: 'Active', style: 'bg-green-100 text-green-800' },
  past_due: { label: 'Past due', style: 'bg-yellow-100 text-yellow-800' },
  canceled: { label: 'Canceled', style: 'bg-red-100 text-red-800' },
  incomplete: { label: 'Incomplete', style: 'bg-orange-100 text-orange-800' },
  incomplete_expired: { label: 'Incomplete expired', style: 'bg-red-100 text-red-700' },
  trialing: { label: 'Trialing', style: 'bg-blue-100 text-blue-800' },
  unpaid: { label: 'Unpaid', style: 'bg-red-100 text-red-800' },
  paused: { label: 'Paused', style: 'bg-purple-100 text-purple-800' },
  ended: { label: 'Ended', style: 'bg-gray-100 text-gray-700' },
} as const satisfies Record<AdminStripeSubscriptionStatus, { label: string; style: string }>;

const ADMIN_STRIPE_SUBSCRIPTION_STATUS_VALUES = [
  ...CANONICAL_STRIPE_SUBSCRIPTION_STATUSES,
  'ended',
] as const satisfies readonly AdminStripeSubscriptionStatus[];

export const STRIPE_SUBSCRIPTION_STATUSES = ADMIN_STRIPE_SUBSCRIPTION_STATUS_VALUES.map(value => ({
  value,
  ...STRIPE_SUBSCRIPTION_STATUS_METADATA[value],
})) as readonly {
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
  return stripeStatusByValue.get(value)?.label ?? value.replace(/_/g, ' ');
}

export function getStripeStatusStyle(value: string): string {
  return stripeStatusByValue.get(value)?.style ?? 'bg-gray-100 text-gray-700';
}
