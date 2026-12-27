import {
  type CodingPlanBillingDateKind,
  type CodingPlanSubscriptionDisplayStatus,
  getCodingPlanBillingDate,
  getCodingPlanDisplayStatus as getSharedCodingPlanDisplayStatus,
  isCodingPlanTerminal,
} from '@kilocode/app-shared/commerce';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { RTL_LANGUAGES, type SupportedLanguage } from '@/i18n/languages';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatNumber } from '@/lib/format';
import { parseTimestamp } from '@/lib/utils';

/** One owned Coding Plan subscription as returned by `codingPlans.listSubscriptions`. */
export type CodingPlanSubscription =
  inferRouterOutputs<MobileRouter>['codingPlans']['listSubscriptions'][number];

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

/** One owned Coding Plan as returned by `codingPlans.getSubscriptionDetail`. */
export type CodingPlanDetail =
  inferRouterOutputs<MobileRouter>['codingPlans']['getSubscriptionDetail'];

/** Provider-reported quota for one managed Coding Plan. */
export type CodingPlanUsage = inferRouterOutputs<MobileRouter>['codingPlans']['getUsage'];

/** One provider-reported quota window within a Coding Plan usage snapshot. */
export type CodingPlanQuotaWindow = CodingPlanUsage['subscription']['windows'][number];

/** One credit billing history row as returned by `codingPlans.getBillingHistory`. */
export type CodingPlanBillingHistoryEntry =
  inferRouterOutputs<MobileRouter>['codingPlans']['getBillingHistory']['entries'][number];

/** The screen's one detail state: loading, first-load error, or the resolved plan. */
export type CodingPlanDetailState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'ready'; readonly subscription: CodingPlanDetail };

export function deriveCodingPlanDetailState({
  isPending,
  data,
}: Readonly<{
  isPending: boolean;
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

/** The quota section's content state: loading, error, empty, or provider windows. */
export type CodingPlanUsageState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'windows'; readonly windows: readonly CodingPlanQuotaWindow[] };

export function deriveCodingPlanUsageState({
  isPending,
  isError,
  data,
}: Readonly<{
  isPending: boolean;
  isError: boolean;
  data: CodingPlanUsage | undefined;
}>): CodingPlanUsageState {
  if (isPending) {
    return { kind: 'loading' };
  }
  if (isError || data === undefined) {
    return { kind: 'error' };
  }
  const windows = data.subscription.windows;
  if (windows.length === 0) {
    return { kind: 'empty' };
  }
  return { kind: 'windows', windows };
}

/** The billing history section's content state, including later-page paging. */
export type CodingPlanBillingHistoryState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'empty'; readonly hasMore: boolean }
  | {
      readonly kind: 'entries';
      readonly entries: readonly CodingPlanBillingHistoryEntry[];
      readonly hasMore: boolean;
      readonly isLoadingMore: boolean;
      readonly isLoadMoreError: boolean;
    };

export function deriveCodingPlanBillingHistoryState({
  entries,
  isPending,
  isError,
  isFetchingNextPage,
  isFetchNextPageError,
  hasMore,
}: Readonly<{
  entries: readonly CodingPlanBillingHistoryEntry[];
  isPending: boolean;
  isError: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  hasMore: boolean;
}>): CodingPlanBillingHistoryState {
  if (isPending && entries.length === 0) {
    return { kind: 'loading' };
  }
  if (isError && entries.length === 0) {
    return { kind: 'error' };
  }
  if (entries.length === 0) {
    return { kind: 'empty', hasMore };
  }
  return {
    kind: 'entries',
    entries,
    hasMore,
    isLoadingMore: isFetchingNextPage,
    isLoadMoreError: isFetchNextPageError,
  };
}

/**
 * Merge cursor-paginated billing history pages into one list. Entries are
 * deduplicated by id while preserving the server's page and row ordering.
 */
export function mergeCodingPlanBillingHistoryEntries(
  pages: readonly (readonly CodingPlanBillingHistoryEntry[])[]
): CodingPlanBillingHistoryEntry[] {
  const seen = new Set<string>();
  const entries: CodingPlanBillingHistoryEntry[] = [];
  for (const page of pages) {
    for (const entry of page) {
      if (!seen.has(entry.id)) {
        seen.add(entry.id);
        entries.push(entry);
      }
    }
  }
  return entries;
}

/** The low-quota threshold for a provider-reported remaining percentage. */
const LOW_REMAINING_PERCENT_THRESHOLD = 10;

/** Whether a quota window needs low-quota emphasis. */
export function isCodingPlanQuotaLow(remainingPercent: number): boolean {
  return remainingPercent <= LOW_REMAINING_PERCENT_THRESHOLD;
}

/** The used share of a quota window, clamped to a valid progress-bar value. */
export function getCodingPlanQuotaDepletion(remainingPercent: number): number {
  return Math.min(100, Math.max(0, 100 - remainingPercent));
}

export function formatCodingPlanRemainingPercent(remainingPercent: number, locale: string): string {
  const formatted = formatNumber(remainingPercent, locale, { maximumFractionDigits: 2 });
  return `${formatted}%`;
}

/** Whether a catalog locale reads right to left. */
export function isCodingPlanRtlLocale(locale: string): boolean {
  return RTL_LANGUAGES.has(locale.split('-')[0] as SupportedLanguage);
}

/** The locale's unit spelling for a quota window length, inflected for the count. */
export function formatCodingPlanQuotaDuration(
  period: CodingPlanQuotaWindow['period'],
  locale: string
): string {
  return formatNumber(period.value, locale, {
    style: 'unit',
    unit: period.unit,
    unitDisplay: 'long',
  });
}

/** The translated price line, with an RTL base mark and an isolated LTR amount. */
export function formatCodingPlanPrice(
  amount: string,
  locale: string,
  {
    days,
    t,
  }: Readonly<{
    days: number;
    t: (key: string, options: Record<string, string | number>) => string;
  }>
): string {
  const label = (displayAmount: string) =>
    days === 30
      ? t('codingPlans.priceMonthly', { amount: displayAmount })
      : t('codingPlans.priceForDays', { amount: displayAmount, days });
  return isCodingPlanRtlLocale(locale)
    ? `\u200F${label(isolateLtrBidiText(amount))}`
    : label(amount);
}

const CODING_PLAN_SUBSCRIPTION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Normalize the route's subscription id. Missing, repeated, or malformed values
 * return null so the screen can render a safe error state without issuing a read.
 */
function singleSubscriptionIdParam(value: string | readonly string[] | undefined): string | null {
  if (Array.isArray(value)) {
    return value.length === 1 ? (value[0] ?? null) : null;
  }
  return (value as string | undefined) ?? null;
}

export function normalizeCodingPlanSubscriptionId(
  value: string | readonly string[] | undefined
): string | null {
  const candidate = singleSubscriptionIdParam(value);
  if (candidate === null || !CODING_PLAN_SUBSCRIPTION_ID.test(candidate)) {
    return null;
  }
  return candidate;
}
