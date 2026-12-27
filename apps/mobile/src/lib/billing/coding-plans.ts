import {
  type CodingPlanBillingDateKind,
  type CodingPlanSubscriptionDisplayStatus,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus as getSharedCodingPlanDisplayStatus,
  isCodingPlanTerminal,
} from '@kilocode/app-shared/commerce';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { formatNumber } from '@/lib/format';
import { parseTimestamp } from '@/lib/utils';

/** One owned Coding Plan subscription as returned by `codingPlans.listSubscriptions`. */
export type CodingPlanSubscription =
  inferRouterOutputs<MobileRouter>['codingPlans']['listSubscriptions'][number];

/** One owned Coding Plan subscription as returned by `codingPlans.getSubscriptionDetail`. */
export type CodingPlanDetail =
  inferRouterOutputs<MobileRouter>['codingPlans']['getSubscriptionDetail'];

type CodingPlanUsage = inferRouterOutputs<MobileRouter>['codingPlans']['getUsage'];

/** One provider-reported quota window as returned by `codingPlans.getUsage`. */
export type CodingPlanQuotaWindow = CodingPlanUsage['subscription']['windows'][number];

type CodingPlanBillingHistory =
  inferRouterOutputs<MobileRouter>['codingPlans']['getBillingHistory'];

/** One credit billing-history entry from `codingPlans.getBillingHistory`. */
export type CodingPlanBillingEntry = Extract<
  CodingPlanBillingHistory['entries'][number],
  { kind: 'credits' }
>;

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

/** The remaining share of a quota window, clamped to 0–100. */
export function getCodingPlanQuotaRemaining(remainingPercent: number): number {
  return Math.min(100, Math.max(0, remainingPercent));
}

/** The number of ten-segment bar segments filled for a remaining percentage. */
export function getCodingPlanQuotaFilledSegments(remainingPercent: number): number {
  const remaining = getCodingPlanQuotaRemaining(remainingPercent);
  if (remaining <= 0) {
    return 0;
  }
  return Math.max(1, Math.round(remaining / 10));
}

/** The localized quota window length, e.g. `5 hours` or `أسبوع`. */
export function formatCodingPlanQuotaPeriod(
  period: CodingPlanQuotaWindow['period'],
  locale: string
): string {
  return formatNumber(period.value, locale, {
    style: 'unit',
    unit: period.unit,
    unitDisplay: 'long',
  });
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

/** The detail screen's one content state: loading, empty, first-load error, or the plan. */
export type CodingPlanDetailState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'error' }
  | {
      readonly kind: 'ready';
      readonly subscription: CodingPlanDetail;
      readonly stale: boolean;
    };

/**
 * Derive the detail screen's state from its read. A missing subscription id is
 * the empty state, a failed refresh over a settled plan keeps the plan, and
 * only a failure with no settled plan replaces the screen with the error state.
 */
export function deriveCodingPlanDetailState({
  isPending,
  isError,
  subscriptionId,
  data,
}: Readonly<{
  isPending: boolean;
  isError: boolean;
  subscriptionId: string | undefined;
  data: CodingPlanDetail | undefined;
}>): CodingPlanDetailState {
  if (subscriptionId === undefined || subscriptionId.length === 0) {
    return { kind: 'empty' };
  }
  if (data !== undefined) {
    return { kind: 'ready', subscription: data, stale: isError };
  }
  if (isPending) {
    return { kind: 'loading' };
  }
  return { kind: 'error' };
}

/** The quota section's one content state: loading, error, empty, or windows. */
export type CodingPlanUsageState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'empty'; readonly stale: boolean }
  | {
      readonly kind: 'windows';
      readonly windows: readonly CodingPlanQuotaWindow[];
      readonly fetchedAt: string;
      readonly stale: boolean;
    };

/** Derive the quota section's state from `codingPlans.getUsage`. */
export function deriveCodingPlanUsageState({
  isPending,
  isError,
  data,
}: Readonly<{
  isPending: boolean;
  isError: boolean;
  data: CodingPlanUsage | undefined;
}>): CodingPlanUsageState {
  if (data !== undefined) {
    const windows = data.subscription.windows;
    if (windows.length === 0) {
      return { kind: 'empty', stale: isError };
    }
    return { kind: 'windows', windows, fetchedAt: data.fetchedAt, stale: isError };
  }
  if (isPending) {
    return { kind: 'loading' };
  }
  return { kind: 'error' };
}

/** The billing-history section's one content state: loading, error, empty, or entries. */
export type CodingPlanBillingHistoryState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'empty'; readonly stale: boolean }
  | {
      readonly kind: 'entries';
      readonly entries: readonly CodingPlanBillingEntry[];
      readonly hasMore: boolean;
      readonly stale: boolean;
    };

/** Derive the billing-history section's state from its loaded pages. */
export function deriveCodingPlanBillingHistoryState({
  isPending,
  isError,
  pages,
}: Readonly<{
  isPending: boolean;
  isError: boolean;
  pages: readonly CodingPlanBillingHistory[] | undefined;
}>): CodingPlanBillingHistoryState {
  if (pages !== undefined) {
    const entries = pages
      .flatMap(page => page.entries)
      .filter((entry): entry is CodingPlanBillingEntry => entry.kind === 'credits');
    if (entries.length === 0) {
      return { kind: 'empty', stale: isError };
    }
    return {
      kind: 'entries',
      entries,
      hasMore: pages.at(-1)?.hasMore === true,
      stale: isError,
    };
  }
  if (isPending) {
    return { kind: 'loading' };
  }
  return { kind: 'error' };
}
