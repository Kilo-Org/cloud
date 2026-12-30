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

export const CODING_PLAN_STATUS_BADGE_CLASS = {
  active: 'border-good-tile-border bg-good-tile-bg',
  pending_cancellation: 'border-warn-tile-border bg-warn-tile-bg',
  past_due: 'border-danger-tile-border bg-danger-tile-bg',
  canceled: 'border-border bg-hair-soft',
} satisfies Record<CodingPlanDisplayStatus, string>;

export const CODING_PLAN_STATUS_BADGE_TEXT_CLASS = {
  active: 'text-good',
  pending_cancellation: 'text-warn',
  past_due: 'text-destructive',
  canceled: 'text-muted-foreground',
} satisfies Record<CodingPlanDisplayStatus, string>;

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

/** Whether the card offers the destructive cancel-at-period-end action. */
export function canCancelCodingPlan(
  subscription: Pick<CodingPlanSubscription, 'status' | 'cancelAtPeriodEnd'>
): boolean {
  return subscription.status === 'active' && !subscription.cancelAtPeriodEnd;
}

/** The detail screen's one content state: loading, first-load error, empty, or the subscription. */
export type CodingPlanDetailState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'ready'; readonly subscription: CodingPlanSubscription };

/**
 * Derive the detail screen's visible state from its read. A pending first read
 * shows the loading skeleton, a failed read with no payload shows the error
 * state, a missing payload shows the empty state, and any settled subscription
 * is ready — even while a background refetch is failing.
 */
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
  if (data == null) {
    return isError ? { kind: 'error' } : { kind: 'empty' };
  }
  return { kind: 'ready', subscription: data };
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
