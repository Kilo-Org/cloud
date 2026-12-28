import {
  type CodingPlanBillingDateKind,
  type CodingPlanSubscriptionDisplayStatus,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus as getSharedCodingPlanDisplayStatus,
  isCodingPlanTerminal,
} from '@kilocode/app-shared/commerce';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { parseTimestamp } from '@/lib/utils';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/** One owned Coding Plan subscription as returned by `codingPlans.listSubscriptions`. */
export type CodingPlanSubscription = RouterOutputs['codingPlans']['listSubscriptions'][number];

/** One owned Coding Plan subscription as returned by `codingPlans.getSubscriptionDetail`. */
export type CodingPlanSubscriptionDetail = RouterOutputs['codingPlans']['getSubscriptionDetail'];

/** Provider-reported quota windows for one managed Coding Plan. */
export type CodingPlanUsage = RouterOutputs['codingPlans']['getUsage'];

/** One page of credit billing history for a Coding Plan subscription. */
export type CodingPlanBillingHistory = RouterOutputs['codingPlans']['getBillingHistory'];

type CodingPlanQuotaWindow = CodingPlanUsage['subscription']['windows'][number];

type CodingPlanBillingEntry = CodingPlanBillingHistory['entries'][number];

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

/** Remaining percentage at or below which a quota window is treated as low. */
export const LOW_QUOTA_REMAINING_PERCENT_THRESHOLD = 10;

export function isCodingPlanQuotaLow(remainingPercent: number): boolean {
  return remainingPercent <= LOW_QUOTA_REMAINING_PERCENT_THRESHOLD;
}

/** Share of a quota window already consumed, clamped to the bar's 0-100 range. */
export function getCodingPlanQuotaDepletion(remainingPercent: number): number {
  return Math.min(100, Math.max(0, 100 - remainingPercent));
}

/** Share of a quota window still remaining, clamped to the bar's 0-100 range. */
export function getCodingPlanQuotaRemainingPercent(remainingPercent: number): number {
  return 100 - getCodingPlanQuotaDepletion(remainingPercent);
}

const QUOTA_PERIOD_LABEL_KEYS = {
  hour: 'codingPlans.quotaPeriodHour',
  day: 'codingPlans.quotaPeriodDay',
  week: 'codingPlans.quotaPeriodWeek',
  month: 'codingPlans.quotaPeriodMonth',
} satisfies Record<CodingPlanQuotaWindow['period']['unit'], string>;

export function codingPlanQuotaPeriodLabelKey(
  unit: CodingPlanQuotaWindow['period']['unit']
): string {
  return QUOTA_PERIOD_LABEL_KEYS[unit];
}

/** The next cursor only while the server reports more rows and still supplies one. */
export function codingPlanBillingHistoryNextCursor(
  page: Pick<CodingPlanBillingHistory, 'hasMore' | 'cursor'>
): string | undefined {
  return page.hasMore && page.cursor !== null ? page.cursor : undefined;
}

export type CodingPlanDetailState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'ready'; readonly subscription: CodingPlanSubscriptionDetail };

export function deriveCodingPlanDetailState({
  isPending,
  data,
}: Readonly<{
  isPending: boolean;
  data: CodingPlanSubscriptionDetail | undefined;
}>): CodingPlanDetailState {
  if (isPending) {
    return { kind: 'loading' };
  }
  if (data === undefined) {
    return { kind: 'error' };
  }
  return { kind: 'ready', subscription: data };
}

export type CodingPlanUsageState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'ready'; readonly usage: CodingPlanUsage };

export function deriveCodingPlanUsageState({
  isPending,
  data,
}: Readonly<{
  isPending: boolean;
  data: CodingPlanUsage | undefined;
}>): CodingPlanUsageState {
  if (isPending) {
    return { kind: 'loading' };
  }
  if (data === undefined) {
    return { kind: 'error' };
  }
  return { kind: 'ready', usage: data };
}

export type CodingPlanBillingHistoryViewState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'empty' }
  | {
      readonly kind: 'rows';
      readonly entries: readonly CodingPlanBillingEntry[];
      readonly hasMore: boolean;
      readonly cursor: string | null;
      readonly loadingMore: boolean;
      readonly loadMoreFailed: boolean;
    };

export function deriveCodingPlanBillingHistoryViewState({
  isPending,
  isError,
  entries,
  hasMore,
  cursor,
  loadingMore = false,
  loadMoreFailed = false,
}: Readonly<{
  isPending: boolean;
  isError: boolean;
  entries: readonly CodingPlanBillingEntry[];
  hasMore: boolean;
  cursor: string | null;
  loadingMore?: boolean;
  loadMoreFailed?: boolean;
}>): CodingPlanBillingHistoryViewState {
  if (isPending && entries.length === 0) {
    return { kind: 'loading' };
  }
  if (isError && entries.length === 0) {
    return { kind: 'error' };
  }
  if (entries.length === 0) {
    return { kind: 'empty' };
  }
  return { kind: 'rows', entries, hasMore, cursor, loadingMore, loadMoreFailed };
}
