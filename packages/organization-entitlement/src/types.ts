/**
 * Canonical OSS sponsorship tier values. Every tier union, guard, and stored
 * schema derives from this tuple so tier contracts cannot drift.
 */
export const OSS_SPONSORSHIP_TIERS = [1, 2, 3] as const;

export type OssSponsorshipTier = (typeof OSS_SPONSORSHIP_TIERS)[number];

const ossSponsorshipTiers: ReadonlySet<number> = new Set(OSS_SPONSORSHIP_TIERS);

export function isOssSponsorshipTier(value: unknown): value is OssSponsorshipTier {
  return typeof value === 'number' && ossSponsorshipTiers.has(value);
}

export type OrganizationTrialStage =
  | 'trial_active'
  | 'trial_ending_soon'
  | 'trial_ending_very_soon'
  | 'trial_expires_today'
  | 'trial_expired_soft'
  | 'trial_expired_hard';

export type OrganizationTrialDisplayStatus = OrganizationTrialStage | 'subscribed';

export type OrganizationEntitlementBypassReason =
  | 'paid_seat_purchase'
  | 'oss_sponsorship'
  | 'trial_messaging_suppressed'
  | 'require_seats_disabled'
  | null;

export type OrganizationEntitlementClassification = {
  bypassReason: OrganizationEntitlementBypassReason;
  daysRemaining: number;
  displayStatus: OrganizationTrialDisplayStatus;
  hasEntitlement: boolean;
  hasPaidSeatEntitlement: boolean;
  isTrialExpiredForEnforcement: boolean;
  trialStatus: OrganizationTrialStage;
};

/**
 * Canonical Stripe subscription status tuple. Provider statuses are an open set
 * in the SDK, but this catalog names every status the platform surfaces or
 * stores; all derived status lists and UI metadata build on it.
 */
export const STRIPE_SUBSCRIPTION_STATUSES = [
  'active',
  'past_due',
  'canceled',
  'incomplete',
  'incomplete_expired',
  'trialing',
  'unpaid',
  'paused',
] as const;

export type StripeSubscriptionStatus = (typeof STRIPE_SUBSCRIPTION_STATUSES)[number];

/**
 * The seat-purchase statuses that must be treated as paying for the
 * organization's subscription. A payment the provider is still retrying stays
 * in this list. Any other stored value requires trial enforcement to stay in
 * force, so membership is kept to the named set and extended only when the
 * provider adds a paying state.
 */
export const PAID_ORGANIZATION_SEAT_SUBSCRIPTION_STATUSES = [
  'active',
  'trialing',
  'past_due',
] as const satisfies readonly StripeSubscriptionStatus[];

export type PaidOrganizationSeatSubscriptionStatus =
  (typeof PAID_ORGANIZATION_SEAT_SUBSCRIPTION_STATUSES)[number];

const paidSeatSubscriptionStatuses: ReadonlySet<string> = new Set(
  PAID_ORGANIZATION_SEAT_SUBSCRIPTION_STATUSES
);

export function isPaidOrganizationSeatSubscriptionStatus(
  status: string
): status is PaidOrganizationSeatSubscriptionStatus {
  return paidSeatSubscriptionStatuses.has(status);
}

/**
 * The provider's subscription statuses plus the additive `'ended'` sentinel that
 * the seat-purchase writer records (`organization-seats.ts` stores the
 * provider's `subscription.status`, or `'ended'`).
 */
export const ORGANIZATION_SEAT_PURCHASE_SUBSCRIPTION_STATUSES = [
  ...STRIPE_SUBSCRIPTION_STATUSES,
  'ended',
] as const;

export type KnownOrganizationSeatPurchaseSubscriptionStatus =
  (typeof ORGANIZATION_SEAT_PURCHASE_SUBSCRIPTION_STATUSES)[number];

/**
 * Seat-purchase statuses that terminate a subscription's seat entitlement.
 */
export const TERMINAL_ORGANIZATION_SEAT_PURCHASE_STATUSES = [
  'ended',
  'canceled',
  'incomplete_expired',
] as const satisfies readonly KnownOrganizationSeatPurchaseSubscriptionStatus[];

export type TerminalOrganizationSeatPurchaseStatus =
  (typeof TERMINAL_ORGANIZATION_SEAT_PURCHASE_STATUSES)[number];

const terminalOrganizationSeatPurchaseStatuses: ReadonlySet<string> = new Set(
  TERMINAL_ORGANIZATION_SEAT_PURCHASE_STATUSES
);

export function isTerminalOrganizationSeatPurchaseStatus(
  status: string
): status is TerminalOrganizationSeatPurchaseStatus {
  return terminalOrganizationSeatPurchaseStatuses.has(status);
}

/**
 * Sentinel for a stored seat-purchase status that is not in the known set. It
 * is never a paying state, so trial enforcement stays in force exactly as an
 * unknown raw string did before.
 */
export const UNRECOGNIZED_ORGANIZATION_SEAT_PURCHASE_STATUS = 'unrecognized' as const;

export type OrganizationSeatPurchaseSubscriptionStatus =
  | KnownOrganizationSeatPurchaseSubscriptionStatus
  | typeof UNRECOGNIZED_ORGANIZATION_SEAT_PURCHASE_STATUS;

const knownSeatPurchaseSubscriptionStatuses: ReadonlySet<string> = new Set(
  ORGANIZATION_SEAT_PURCHASE_SUBSCRIPTION_STATUSES
);

export function isKnownOrganizationSeatPurchaseSubscriptionStatus(
  status: string
): status is KnownOrganizationSeatPurchaseSubscriptionStatus {
  return knownSeatPurchaseSubscriptionStatuses.has(status);
}

/** Narrows one stored seat-purchase status from the database. */
export function toOrganizationSeatPurchaseSubscriptionStatus(
  status: string
): OrganizationSeatPurchaseSubscriptionStatus {
  return isKnownOrganizationSeatPurchaseSubscriptionStatus(status)
    ? status
    : UNRECOGNIZED_ORGANIZATION_SEAT_PURCHASE_STATUS;
}

export type OrganizationEntitlementSettings = {
  suppress_trial_messaging?: boolean;
  oss_sponsorship_tier?: OssSponsorshipTier | null;
};

export type OrganizationEntitlementOrganization = {
  created_at: string;
  free_trial_end_at: string | null;
  require_seats: boolean;
  settings: OrganizationEntitlementSettings;
};

export type OrganizationEntitlementInput = {
  organization: OrganizationEntitlementOrganization;
  /**
   * The stored seat-purchase status, exactly as the database holds it. The
   * column's type is the provider's open status set, so this boundary takes the
   * raw string and narrows it once through
   * {@link toOrganizationSeatPurchaseSubscriptionStatus}; nothing downstream
   * handles an arbitrary string.
   */
  latestSeatPurchaseStatus: string | null;
  now: Date;
};
