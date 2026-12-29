import { type Href } from 'expo-router';
import {
  type CodingPlanBillingDateKind,
  type CodingPlanSubscriptionDisplayStatus,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus as getSharedCodingPlanDisplayStatus,
  isCodingPlanTerminal,
} from '@kilocode/app-shared/commerce';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { formatDate, formatNumber, formatPrefixedMoney } from '@/lib/format';
import { parseTimestamp } from '@/lib/utils';

/** One owned Coding Plan subscription as returned by `codingPlans.listSubscriptions`. */
export type CodingPlanSubscription =
  inferRouterOutputs<MobileRouter>['codingPlans']['listSubscriptions'][number];

/** One owned subscription as returned by `codingPlans.getSubscriptionDetail`. */
export type CodingPlanDetail =
  inferRouterOutputs<MobileRouter>['codingPlans']['getSubscriptionDetail'];

/** The provider-reported quota snapshot returned by `codingPlans.getUsage`. */
export type CodingPlanUsage = inferRouterOutputs<MobileRouter>['codingPlans']['getUsage'];

export type CodingPlanQuotaWindow = CodingPlanUsage['subscription']['windows'][number];

/** One page of credit billing history returned by `codingPlans.getBillingHistory`. */
export type CodingPlanBillingHistoryPage =
  inferRouterOutputs<MobileRouter>['codingPlans']['getBillingHistory'];

export type CodingPlanBillingHistoryEntry = Extract<
  CodingPlanBillingHistoryPage['entries'][number],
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

export const LOW_QUOTA_REMAINING_PERCENT_THRESHOLD = 10;

/** How much of a quota window has been used, clamped to the 0-100 bar. */
export function getCodingPlanQuotaDepletion(remainingPercent: number): number {
  return Math.min(100, Math.max(0, 100 - remainingPercent));
}

/** Whether a quota window is at or below the low-quota threshold. */
export function isCodingPlanQuotaLow(remainingPercent: number): boolean {
  return remainingPercent <= LOW_QUOTA_REMAINING_PERCENT_THRESHOLD;
}

export function formatCodingPlanRemainingPercent(remainingPercent: number, locale = 'en'): string {
  return `${formatNumber(remainingPercent, locale, { maximumFractionDigits: 2 })}%`;
}

const QUOTA_PERIOD_LABEL_KEYS = {
  hour: 'codingPlans.quotaPeriodHour',
  day: 'codingPlans.quotaPeriodDay',
  week: 'codingPlans.quotaPeriodWeek',
  month: 'codingPlans.quotaPeriodMonth',
} as const satisfies Record<CodingPlanQuotaWindow['period']['unit'], string>;

export function codingPlanQuotaPeriodLabelKey(
  period: CodingPlanQuotaWindow['period']
): (typeof QUOTA_PERIOD_LABEL_KEYS)[CodingPlanQuotaWindow['period']['unit']] {
  return QUOTA_PERIOD_LABEL_KEYS[period.unit];
}

export function formatCodingPlanQuotaReset(resetsAt: string, locale = 'en'): string {
  return formatDate(parseTimestamp(resetsAt), locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

/** A credit billing-history amount, converted from microdollars for display. */
export function formatCodingPlanBillingAmount(amountMicrodollars: number, locale = 'en'): string {
  return formatPrefixedMoney(Math.abs(fromMicrodollars(amountMicrodollars)), locale);
}

/** The detail screen's one content state: loading, error, or a settled subscription. */
export type CodingPlanDetailState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'ready'; readonly subscription: CodingPlanDetail };

export function deriveCodingPlanDetailState({
  isPending,
  data,
}: Readonly<{
  isPending: boolean;
  isError: boolean;
  data: CodingPlanDetail | undefined;
}>): CodingPlanDetailState {
  if (isPending) {
    return { kind: 'loading' };
  }
  if (data === undefined) {
    return { kind: 'error' };
  }
  return { kind: 'ready', subscription: data };
}

/** The quota card's one content state: loading, error, empty, or windows to render. */
export type CodingPlanUsageState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'ready'; readonly usage: CodingPlanUsage };

export function deriveCodingPlanUsageState({
  isPending,
  data,
}: Readonly<{
  isPending: boolean;
  isError: boolean;
  data: CodingPlanUsage | undefined;
}>): CodingPlanUsageState {
  if (isPending) {
    return { kind: 'loading' };
  }
  if (data === undefined) {
    return { kind: 'error' };
  }
  if (data.subscription.windows.length === 0) {
    return { kind: 'empty' };
  }
  return { kind: 'ready', usage: data };
}

/** The billing history section's visible state, including the total loaded entries. */
export type CodingPlanBillingHistoryState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly stale: boolean }
  | { readonly kind: 'empty'; readonly stale: boolean }
  | {
      readonly kind: 'rows';
      readonly entries: readonly CodingPlanBillingHistoryEntry[];
      readonly stale: boolean;
    };

export function deriveCodingPlanBillingHistoryState({
  isPending,
  isError,
  entries,
}: Readonly<{
  isPending: boolean;
  isError: boolean;
  entries: readonly CodingPlanBillingHistoryEntry[];
}>): CodingPlanBillingHistoryState {
  if (isPending && entries.length === 0) {
    return { kind: 'loading' };
  }
  const stale = isError;
  if (entries.length === 0) {
    return isError ? { kind: 'error', stale } : { kind: 'empty', stale };
  }
  return { kind: 'rows', entries, stale };
}

const SUBSCRIPTION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidCodingPlanSubscriptionId(value: string): boolean {
  return SUBSCRIPTION_ID_PATTERN.test(value);
}

function isReadonlyStringArray(value: string | readonly string[]): value is readonly string[] {
  return Array.isArray(value);
}

export function parseCodingPlanDetailSubscriptionId(params: {
  readonly subscriptionId?: string | readonly string[];
}): string | null {
  const value = params.subscriptionId;
  if (value === undefined || isReadonlyStringArray(value)) {
    return null;
  }
  return isValidCodingPlanSubscriptionId(value) ? value : null;
}

export function codingPlanDetailHref(subscriptionId: string): Href {
  return `/(app)/(tabs)/(3_profile)/coding-plan-detail?subscriptionId=${encodeURIComponent(
    subscriptionId
  )}` as Href;
}
