import type { KnownOrganizationSeatPurchaseSubscriptionStatus } from '@kilocode/app-shared/commerce';

export type SubscriptionStatusTone = 'success' | 'info' | 'warning' | 'danger' | 'neutral';

export type SubscriptionStatusMetadata = {
  label: string;
  tone: SubscriptionStatusTone;
};

type ExtendedSubscriptionStatus =
  | KnownOrganizationSeatPurchaseSubscriptionStatus
  | 'pending_payment'
  | 'pending_settlement'
  | 'suspended'
  | 'pending_cancellation'
  | 'cancel_at_period_end'
  | 'cancelled';

/**
 * Canonical presentation metadata for every subscription status surfaced in the
 * web app. Kept free of React/UI imports so both client components and
 * server-side modules can share this single source of truth.
 */
export const SUBSCRIPTION_STATUS_METADATA = {
  active: { label: 'Active', tone: 'success' },
  pending_payment: { label: 'Awaiting Payment', tone: 'warning' },
  pending_settlement: { label: 'Pending Settlement', tone: 'info' },
  trialing: { label: 'Trialing', tone: 'info' },
  past_due: { label: 'Past due', tone: 'warning' },
  unpaid: { label: 'Unpaid', tone: 'danger' },
  paused: { label: 'Paused', tone: 'warning' },
  suspended: { label: 'Suspended', tone: 'danger' },
  pending_cancellation: { label: 'Cancellation Pending', tone: 'warning' },
  cancel_at_period_end: { label: 'Cancellation Scheduled', tone: 'warning' },
  canceled: { label: 'Canceled', tone: 'neutral' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
  ended: { label: 'Ended', tone: 'neutral' },
  incomplete_expired: { label: 'Incomplete expired', tone: 'neutral' },
  incomplete: { label: 'Incomplete', tone: 'warning' },
} as const satisfies Record<ExtendedSubscriptionStatus, SubscriptionStatusMetadata>;

export function hasSubscriptionStatusMetadata(status: string): boolean {
  return Object.hasOwn(SUBSCRIPTION_STATUS_METADATA, status);
}

export function getSubscriptionStatusMetadata(
  status: string
): SubscriptionStatusMetadata | undefined {
  return hasSubscriptionStatusMetadata(status)
    ? SUBSCRIPTION_STATUS_METADATA[status as keyof typeof SUBSCRIPTION_STATUS_METADATA]
    : undefined;
}

export function getSubscriptionStatusTone(status: string): SubscriptionStatusTone {
  return getSubscriptionStatusMetadata(status)?.tone ?? 'neutral';
}

export function formatSubscriptionStatusLabel(status: string): string {
  const metadata = getSubscriptionStatusMetadata(status);
  if (metadata) return metadata.label;

  return status.replace(/_/g, ' ').replace(/\b\w/g, char => char.toUpperCase());
}
