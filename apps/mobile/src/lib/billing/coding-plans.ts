/* eslint-disable max-lines -- Coding Plan list, detail, quota, routing, and billing helpers share one pure module. */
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

type CodingPlanUsage = inferRouterOutputs<MobileRouter>['codingPlans']['getUsage'];
export type CodingPlanQuotaWindow = CodingPlanUsage['subscription']['windows'][number];

type CodingPlanBillingHistory =
  inferRouterOutputs<MobileRouter>['codingPlans']['getBillingHistory'];
type CodingPlanBillingHistoryWireEntry = CodingPlanBillingHistory['entries'][number];
type CodingPlanBillingHistoryEntry = Extract<
  CodingPlanBillingHistoryWireEntry,
  { kind: 'credits' }
>;
type CodingPlanBillingHistoryPage = Readonly<{
  entries: readonly CodingPlanBillingHistoryWireEntry[];
  hasMore: boolean;
  cursor: string | null;
}>;

const LOW_REMAINING_PERCENT_THRESHOLD = 10;

const QUOTA_PERIOD_LABEL_KEYS = {
  hour: 'codingPlans.quotaPeriodHour',
  day: 'codingPlans.quotaPeriodDay',
  week: 'codingPlans.quotaPeriodWeek',
  month: 'codingPlans.quotaPeriodMonth',
} as const satisfies Record<CodingPlanQuotaWindow['period']['unit'], string>;

export function codingPlanQuotaPeriodLabelKey(
  unit: CodingPlanQuotaWindow['period']['unit']
): (typeof QUOTA_PERIOD_LABEL_KEYS)[CodingPlanQuotaWindow['period']['unit']] {
  return QUOTA_PERIOD_LABEL_KEYS[unit];
}

export function formatCodingPlanRemainingPercent(remainingPercent: number, locale: string): string {
  return `${formatNumber(remainingPercent, locale, { maximumFractionDigits: 2 })}%`;
}

export function getCodingPlanQuotaDepletion(remainingPercent: number): number {
  return Math.min(100, Math.max(0, 100 - remainingPercent));
}

export function isCodingPlanQuotaLow(remainingPercent: number): boolean {
  return remainingPercent <= LOW_REMAINING_PERCENT_THRESHOLD;
}

const CODING_PLAN_BILLING_PREFIX = 'Coding plan: ';

/**
 * Split a fallback billing description into the plan it charged so the row can
 * use the reader's language around the proper-noun plan name. Descriptions
 * without the generated prefix stay as recorded.
 */
export function parseCodingPlanBillingEntryDescription(
  description: string
):
  | { readonly kind: 'coding-plan'; readonly plan: string }
  | { readonly kind: 'text'; readonly text: string } {
  if (!description.startsWith(CODING_PLAN_BILLING_PREFIX)) {
    return { kind: 'text', text: description };
  }
  const plan = description.slice(CODING_PLAN_BILLING_PREFIX.length).trim();
  return plan.length === 0 ? { kind: 'text', text: description } : { kind: 'coding-plan', plan };
}

export type CodingPlanDetailState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'error' }
  | {
      readonly kind: 'happy';
      readonly subscription: CodingPlanSubscription;
      readonly stale: boolean;
    };

export function deriveCodingPlanDetailState({
  subscriptionId,
  isPending,
  isError,
  data,
}: Readonly<{
  subscriptionId: string | null;
  isPending: boolean;
  isError: boolean;
  data: CodingPlanSubscription | undefined;
}>): CodingPlanDetailState {
  if (subscriptionId === null) {
    return { kind: 'empty' };
  }
  if (data !== undefined) {
    return { kind: 'happy', subscription: data, stale: isError };
  }
  return isPending ? { kind: 'loading' } : { kind: 'error' };
}

export type CodingPlanQuotaState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'error' }
  | {
      readonly kind: 'happy';
      readonly windows: readonly CodingPlanQuotaWindow[];
      readonly stale: boolean;
    };

export function deriveCodingPlanQuotaState({
  canQueryUsage,
  isPending,
  isError,
  data,
}: Readonly<{
  canQueryUsage: boolean;
  isPending: boolean;
  isError: boolean;
  data: CodingPlanUsage | undefined;
}>): CodingPlanQuotaState {
  if (!canQueryUsage) {
    return { kind: 'empty' };
  }
  if (data !== undefined) {
    const windows = data.subscription.windows;
    return windows.length === 0 ? { kind: 'empty' } : { kind: 'happy', windows, stale: isError };
  }
  return isPending ? { kind: 'loading' } : { kind: 'error' };
}

export type CodingPlanApiKeyRouting =
  | {
      readonly kind: 'managed';
      readonly setupKey: 'codingPlans.apiKeyInstalled';
      readonly routeLabel: string;
    }
  | {
      readonly kind: 'unmanaged';
      readonly setupKey: 'codingPlans.apiKeyNotInstalled';
      readonly routingKey: 'codingPlans.routingNotConfigured';
    };

export function getCodingPlanApiKeyRouting(
  subscription: Pick<CodingPlanSubscription, 'hasInstalledByokKey' | 'routeLabel'>
): CodingPlanApiKeyRouting {
  return subscription.hasInstalledByokKey
    ? {
        kind: 'managed',
        setupKey: 'codingPlans.apiKeyInstalled',
        routeLabel: subscription.routeLabel,
      }
    : {
        kind: 'unmanaged',
        setupKey: 'codingPlans.apiKeyNotInstalled',
        routingKey: 'codingPlans.routingNotConfigured',
      };
}

export type CodingPlanBillingHistoryState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'empty'; readonly stale: boolean }
  | {
      readonly kind: 'rows';
      readonly entries: readonly CodingPlanBillingHistoryEntry[];
      readonly hasMore: boolean;
      readonly stale: boolean;
    };

function mergeCodingPlanBillingHistoryPages(
  pages: readonly CodingPlanBillingHistoryPage[]
): CodingPlanBillingHistoryEntry[] {
  const seen = new Set<string>();
  const entries: CodingPlanBillingHistoryEntry[] = [];
  for (const page of pages) {
    for (const entry of page.entries) {
      if (entry.kind === 'credits' && !seen.has(entry.id)) {
        seen.add(entry.id);
        entries.push(entry);
      }
    }
  }
  return entries;
}

export function deriveCodingPlanBillingHistoryState({
  isPending,
  isError,
  pages,
  hasMore,
}: Readonly<{
  isPending: boolean;
  isError: boolean;
  pages: readonly CodingPlanBillingHistoryPage[] | undefined;
  hasMore: boolean;
}>): CodingPlanBillingHistoryState {
  if (isPending && pages === undefined) {
    return { kind: 'loading' };
  }
  if (pages === undefined) {
    return { kind: 'error' };
  }
  const entries = mergeCodingPlanBillingHistoryPages(pages);
  if (entries.length === 0) {
    return { kind: 'empty', stale: isError };
  }
  return { kind: 'rows', entries, hasMore, stale: isError };
}
