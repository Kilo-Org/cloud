import {
  type CodingPlanBillingDateKind,
  type CodingPlanSubscriptionDisplayStatus,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus as getSharedCodingPlanDisplayStatus,
  isCodingPlanTerminal,
} from '@kilocode/app-shared/commerce';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { parseTimestamp } from '@/lib/utils';

/** One owned Coding Plan subscription as returned by `codingPlans.listSubscriptions`. */
export type CodingPlanSubscription =
  inferRouterOutputs<MobileRouter>['codingPlans']['listSubscriptions'][number];

/** One provider-reported quota window returned by `codingPlans.getUsage`. */
export type CodingPlanQuotaWindow =
  inferRouterOutputs<MobileRouter>['codingPlans']['getUsage']['subscription']['windows'][number];

type CodingPlanBillingHistoryEntry =
  inferRouterOutputs<MobileRouter>['codingPlans']['getBillingHistory']['entries'][number];

/** One credit billing-history entry returned by `codingPlans.getBillingHistory`. */
export type CodingPlanBillingEntry = Extract<CodingPlanBillingHistoryEntry, { kind: 'credits' }>;

export type CodingPlanDisplayStatus = CodingPlanSubscriptionDisplayStatus;

/** The badge shown for a subscription: an active plan set to cancel reads as cancelling. */
export function getCodingPlanDisplayStatus(
  subscription: Pick<CodingPlanSubscription, 'status' | 'cancelAtPeriodEnd'>
): CodingPlanDisplayStatus {
  return getSharedCodingPlanDisplayStatus(subscription);
}

export { getCodingPlanBillingDate };

const STATUS_LABEL_KEYS = {
  active: 'kiloPass.statusActive',
  pending_cancellation: 'organization.kiloPass.canceling',
  past_due: 'kiloPass.statusPastDue',
  canceled: 'codingPlans.statusCanceled',
} satisfies Record<CodingPlanDisplayStatus, string>;

export function codingPlanStatusLabelKey(status: CodingPlanDisplayStatus): string {
  return STATUS_LABEL_KEYS[status];
}

const BILLING_DATE_LABEL_KEYS = {
  ended: 'codingPlans.billingDateEndedAt',
  grace: 'codingPlans.billingDateGraceExpires',
  'access-ends': 'codingPlans.billingDateAccessEnds',
  renews: 'codingPlans.billingDateRenewsAt',
} satisfies Record<CodingPlanBillingDateKind, string>;

export function codingPlanBillingDateLabelKey(kind: CodingPlanBillingDateKind): string {
  return BILLING_DATE_LABEL_KEYS[kind];
}

export function codingPlanAttentionNoteKey(
  status: CodingPlanDisplayStatus
): 'codingPlans.attentionPastDue' | 'codingPlans.attentionPendingCancellation' | null {
  if (status === 'past_due') {
    return 'codingPlans.attentionPastDue';
  }
  if (status === 'pending_cancellation') {
    return 'codingPlans.attentionPendingCancellation';
  }
  return null;
}

const LOW_REMAINING_PERCENT_THRESHOLD = 10;

/** Whether a provider-reported quota window is at or below the low-quota threshold. */
export function isCodingPlanQuotaLow(remainingPercent: number): boolean {
  return remainingPercent <= LOW_REMAINING_PERCENT_THRESHOLD;
}

const QUOTA_PERIOD_WINDOW_KEYS = {
  hour: 'codingPlans.detail.quotaWindowHour',
  day: 'codingPlans.detail.quotaWindowDay',
  week: 'codingPlans.detail.quotaWindowWeek',
  month: 'codingPlans.detail.quotaWindowMonth',
} satisfies Record<CodingPlanQuotaWindow['period']['unit'], string>;

export function codingPlanQuotaPeriodWindowKey(
  unit: CodingPlanQuotaWindow['period']['unit']
): string {
  return QUOTA_PERIOD_WINDOW_KEYS[unit];
}

const LIVE_STATUS_RANK = {
  past_due: 0,
  pending_cancellation: 1,
  active: 2,
  canceled: 3,
} satisfies Record<CodingPlanDisplayStatus, number>;

function billingDateMs(subscription: CodingPlanSubscription): number {
  return parseTimestamp(getCodingPlanBillingDate(subscription).date).getTime();
}

type CodingPlanGroups = Readonly<{
  readonly live: readonly CodingPlanSubscription[];
  readonly ended: readonly CodingPlanSubscription[];
}>;

/**
 * Split subscriptions into live and ended groups. Live plans put the ones that
 * need attention first, then order by their next billing date; ended plans
 * show the most recently ended first. Both tie-break by id so a list never
 * reorders between renders, and the input array is left untouched.
 */
export function partitionCodingPlanSubscriptions(
  subscriptions: readonly CodingPlanSubscription[]
): CodingPlanGroups {
  const live: CodingPlanSubscription[] = [];
  const ended: CodingPlanSubscription[] = [];
  for (const subscription of subscriptions) {
    if (isCodingPlanTerminal(subscription.status)) {
      ended.push(subscription);
    } else {
      live.push(subscription);
    }
  }
  live.sort((left, right) => {
    const rank =
      LIVE_STATUS_RANK[getCodingPlanDisplayStatus(left)] -
      LIVE_STATUS_RANK[getCodingPlanDisplayStatus(right)];
    if (rank !== 0) {
      return rank;
    }
    const date = billingDateMs(left) - billingDateMs(right);
    if (date !== 0) {
      return date;
    }
    return left.id.localeCompare(right.id);
  });
  ended.sort((left, right) => {
    const date = billingDateMs(right) - billingDateMs(left);
    if (date !== 0) {
      return date;
    }
    return left.id.localeCompare(right.id);
  });
  return { live, ended };
}

/** The screen's one content state: loading, first-load error, empty, or rows (possibly stale). */
export type CodingPlansListState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'empty'; readonly stale: boolean }
  | {
      readonly kind: 'rows';
      readonly live: readonly CodingPlanSubscription[];
      readonly ended: readonly CodingPlanSubscription[];
      readonly stale: boolean;
    };

/**
 * Derive the list's visible state from the read. A failed background refetch
 * keeps the rows or the empty state already on screen and marks them stale;
 * only a failure with no settled payload replaces the screen with the error
 * state.
 */
export function deriveCodingPlansListState({
  isPending,
  isError,
  data,
}: Readonly<{
  isPending: boolean;
  isError: boolean;
  data: readonly CodingPlanSubscription[] | undefined;
}>): CodingPlansListState {
  if (isPending) {
    return { kind: 'loading' };
  }
  if (data === undefined) {
    return { kind: 'error' };
  }
  if (data.length === 0) {
    return { kind: 'empty', stale: isError };
  }
  const { live, ended } = partitionCodingPlanSubscriptions(data);
  return { kind: 'rows', live, ended, stale: isError };
}

/** The detail screen's one content state: loading, error, empty, or the subscription. */
export type CodingPlanDetailState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'detail'; readonly subscription: CodingPlanSubscription };

/** Derive the detail's visible state from the `getSubscriptionDetail` read. */
export function deriveCodingPlanDetailState({
  isPending,
  isError,
  data,
}: Readonly<{
  isPending: boolean;
  isError: boolean;
  data: CodingPlanSubscription | null | undefined;
}>): CodingPlanDetailState {
  if (isPending) {
    return { kind: 'loading' };
  }
  if (isError) {
    return { kind: 'error' };
  }
  if (data == null) {
    return { kind: 'empty' };
  }
  return { kind: 'detail', subscription: data };
}

/** The quota section's state: loading, an inline error, or the provider's windows. */
export type CodingPlanUsageState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly retryable: boolean }
  | { readonly kind: 'ready'; readonly windows: readonly CodingPlanQuotaWindow[] };

/** Derive the quota section's state from the `getUsage` read. */
export function deriveCodingPlanUsageState({
  isPending,
  isError,
  retryable,
  windows,
}: Readonly<{
  isPending: boolean;
  isError: boolean;
  retryable: boolean;
  windows: readonly CodingPlanQuotaWindow[] | undefined;
}>): CodingPlanUsageState {
  if (isPending) {
    return { kind: 'loading' };
  }
  if (isError) {
    return { kind: 'error', retryable };
  }
  return { kind: 'ready', windows: windows ?? [] };
}

/** The billing-history section's state, independent of the plan detail read. */
export type CodingPlanBillingHistoryState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly retryable: boolean }
  | { readonly kind: 'empty' }
  | {
      readonly kind: 'entries';
      readonly entries: readonly CodingPlanBillingEntry[];
      readonly hasMore: boolean;
      readonly loadingMore: boolean;
      readonly loadMoreError: boolean;
      readonly retryable: boolean;
    };

/** Derive the billing-history section's state from the paged read. */
export function deriveCodingPlanBillingHistoryState({
  isPending,
  isError,
  isFetchNextPageError,
  isFetchingNextPage,
  hasNextPage,
  entries,
  retryable,
}: Readonly<{
  isPending: boolean;
  isError: boolean;
  isFetchNextPageError: boolean;
  isFetchingNextPage: boolean;
  hasNextPage: boolean;
  entries: readonly CodingPlanBillingEntry[];
  retryable: boolean;
}>): CodingPlanBillingHistoryState {
  if (isPending) {
    return { kind: 'loading' };
  }
  if (isError && entries.length === 0) {
    return { kind: 'error', retryable };
  }
  if (entries.length === 0) {
    return { kind: 'empty' };
  }
  return {
    kind: 'entries',
    entries,
    hasMore: hasNextPage,
    loadingMore: isFetchingNextPage,
    loadMoreError: isFetchNextPageError,
    retryable,
  };
}
