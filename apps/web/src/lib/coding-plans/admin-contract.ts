// Client-safe validation limits shared by the Coding Plans admin UI and tRPC router.
// Keep this module free of server-only imports so client components can import it.

export const CODING_PLAN_EXTENSION_DAYS_MIN = 1;
export const CODING_PLAN_EXTENSION_DAYS_MAX = 90;

export const CODING_PLAN_INVENTORY_REDUCTION_COUNT_MIN = 1;
export const CODING_PLAN_INVENTORY_REDUCTION_COUNT_MAX = 1000;

export const CODING_PLAN_INSIGHTS_RANGE_DAYS = [7, 14, 30] as const;

export type InsightsRangeDays = (typeof CODING_PLAN_INSIGHTS_RANGE_DAYS)[number];

export const CODING_PLAN_SUBSCRIPTION_DISPLAY_STATUSES = [
  'active',
  'pending_cancellation',
  'past_due',
  'canceled',
] as const;

export type CodingPlanSubscriptionDisplayStatus =
  (typeof CODING_PLAN_SUBSCRIPTION_DISPLAY_STATUSES)[number];

export const CODING_PLAN_SUBSCRIPTION_DISPLAY_STATUS_LABELS = {
  active: 'Active',
  pending_cancellation: 'Cancellation pending',
  past_due: 'Past due',
  canceled: 'Canceled',
} satisfies Record<CodingPlanSubscriptionDisplayStatus, string>;

export const getCodingPlanDisplayStatus = (params: {
  status: string;
  cancelAtPeriodEnd: boolean;
}): string =>
  params.status === 'active' && params.cancelAtPeriodEnd ? 'pending_cancellation' : params.status;
