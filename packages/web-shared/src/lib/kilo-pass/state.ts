import 'server-only';

import {
  kilo_pass_pause_events,
  kilo_pass_store_purchases,
  kilo_pass_subscriptions,
} from '@kilocode/db/schema';
import type { StripeSubscriptionStatus } from '@kilocode/db/schema-types';

import type { DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import {
  type KiloPassPaymentProvider,
  KiloPassPaymentProvider as KiloPassPaymentProviderValue,
  type KiloPassCadence,
  type KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import { isStripeSubscriptionEnded } from '@kilocode/web-shared/lib/kilo-pass/stripe-subscription-status';
import { dayjs } from '@kilocode/web-shared/lib/kilo-pass/dayjs';
import { pickKiloPassSubscriptionForProjection } from '@kilocode/worker-utils/kilo-pass-bonus-projection';

export type KiloPassSubscriptionState = {
  subscriptionId: string;
  stripeSubscriptionId: string | null;
  paymentProvider: KiloPassPaymentProvider;
  providerSubscriptionId: string | null;
  tier: KiloPassTier;
  cadence: KiloPassCadence;
  status: StripeSubscriptionStatus;
  cancelAtPeriodEnd: boolean;
  currentStreakMonths: number;
  nextYearlyIssueAt: string | null;
  startedAt: string | null;
  /** Absent on a state a caller assembles rather than reads from a row. */
  endedAt?: string | null;
  resumesAt: string | null;
};

/** The columns `getKiloPassStateForUser` reads, keyed to the state they project into. */
type KiloPassSubscriptionRowForState = Omit<KiloPassSubscriptionState, 'endedAt' | 'resumesAt'> & {
  endedAt: string | null;
  createdAt: string;
};

/** The subscription columns selected for both the locking and joined reads. */
const subscriptionStateSelection = {
  kiloUserId: kilo_pass_subscriptions.kilo_user_id,
  subscriptionId: kilo_pass_subscriptions.id,
  stripeSubscriptionId: kilo_pass_subscriptions.stripe_subscription_id,
  paymentProvider: kilo_pass_subscriptions.payment_provider,
  providerSubscriptionId: kilo_pass_subscriptions.provider_subscription_id,
  tier: kilo_pass_subscriptions.tier,
  cadence: kilo_pass_subscriptions.cadence,
  status: kilo_pass_subscriptions.status,
  cancelAtPeriodEnd: kilo_pass_subscriptions.cancel_at_period_end,
  currentStreakMonths: kilo_pass_subscriptions.current_streak_months,
  nextYearlyIssueAt: kilo_pass_subscriptions.next_yearly_issue_at,
  startedAt: kilo_pass_subscriptions.started_at,
  endedAt: kilo_pass_subscriptions.ended_at,
  createdAt: kilo_pass_subscriptions.created_at,
};

type KiloPassSubscriptionRowWithDetails = KiloPassSubscriptionRowForState & {
  kiloUserId: string;
  openPauseEventId: string | null;
  openPauseResumesAt: string | null;
  latestStorePurchaseExpiresAt: string | null;
};

function toKiloPassSubscriptionState(
  selected: KiloPassSubscriptionRowForState,
  overrides: Pick<KiloPassSubscriptionState, 'status' | 'cancelAtPeriodEnd' | 'resumesAt'> & {
    /** A date a caller derives instead of the stored one, such as a store expiry. */
    endedAt?: string;
  }
): KiloPassSubscriptionState {
  return {
    subscriptionId: selected.subscriptionId,
    stripeSubscriptionId: selected.stripeSubscriptionId,
    paymentProvider: selected.paymentProvider,
    providerSubscriptionId: selected.providerSubscriptionId,
    tier: selected.tier,
    cadence: selected.cadence,
    status: overrides.status,
    cancelAtPeriodEnd: overrides.cancelAtPeriodEnd,
    currentStreakMonths: selected.currentStreakMonths,
    nextYearlyIssueAt: normalizeTimestampToIso(selected.nextYearlyIssueAt),
    startedAt: normalizeTimestampToIso(selected.startedAt),
    endedAt: overrides.endedAt ?? normalizeTimestampToIso(selected.endedAt),
    resumesAt: overrides.resumesAt,
  };
}

function isoToMillis(iso: string | null): number | null {
  if (!iso) return null;

  const parsed = dayjs(iso);
  if (!parsed.isValid()) return null;
  return parsed.valueOf();
}

function normalizeTimestampToIso(timestamp: string | null): string | null {
  if (!timestamp) return null;
  const millis = isoToMillis(timestamp);
  if (millis === null) return timestamp;
  return dayjs(millis).utc().toISOString();
}

function isStoreManagedProvider(paymentProvider: KiloPassPaymentProvider): boolean {
  return paymentProvider !== KiloPassPaymentProviderValue.Stripe;
}

function isExpiredAtOrBeforeNow(expiresAt: string | null, nowIso: string): boolean {
  const expiresAtMillis = isoToMillis(expiresAt);
  const nowMillis = isoToMillis(nowIso);
  return expiresAtMillis !== null && nowMillis !== null && expiresAtMillis <= nowMillis;
}

function selectSubscriptionsWithDetails(db: DrizzleConnection) {
  // One open pause event per subscription is enforced by
  // UQ_kilo_pass_pause_events_one_open_per_sub, and the lateral keeps one store
  // purchase per subscription, so the joins never multiply subscription rows.
  const latestStorePurchase = db
    .select({
      expires_at: kilo_pass_store_purchases.expires_at,
    })
    .from(kilo_pass_store_purchases)
    .where(
      and(
        eq(kilo_pass_store_purchases.kilo_pass_subscription_id, kilo_pass_subscriptions.id),
        eq(kilo_pass_store_purchases.payment_provider, kilo_pass_subscriptions.payment_provider),
        ne(kilo_pass_subscriptions.payment_provider, KiloPassPaymentProviderValue.Stripe)
      )
    )
    .orderBy(desc(kilo_pass_store_purchases.purchased_at))
    .limit(1)
    .as('latest_store_purchase');

  return db
    .select({
      ...subscriptionStateSelection,
      openPauseEventId: kilo_pass_pause_events.id,
      openPauseResumesAt: kilo_pass_pause_events.resumes_at,
      latestStorePurchaseExpiresAt: latestStorePurchase.expires_at,
    })
    .from(kilo_pass_subscriptions)
    .leftJoin(
      kilo_pass_pause_events,
      and(
        eq(kilo_pass_pause_events.kilo_pass_subscription_id, kilo_pass_subscriptions.id),
        isNull(kilo_pass_pause_events.resumed_at)
      )
    )
    .leftJoinLateral(latestStorePurchase, sql`true`);
}

function projectKiloPassSubscriptionState(
  selected: KiloPassSubscriptionRowWithDetails
): KiloPassSubscriptionState {
  if (isStoreManagedProvider(selected.paymentProvider)) {
    const nowIso = dayjs().utc().toISOString();
    const expiresAt = selected.latestStorePurchaseExpiresAt;

    // Store subscriptions are historical: notifications no longer change their
    // rows, so derive canceled from the last recorded expiry without writing.
    if (isExpiredAtOrBeforeNow(expiresAt, nowIso)) {
      return toKiloPassSubscriptionState(selected, {
        status: 'canceled',
        cancelAtPeriodEnd: false,
        // A store pass ends when its last recorded purchase expires, so that
        // expiry is the date the pass ended.
        endedAt: normalizeTimestampToIso(expiresAt) ?? undefined,
        resumesAt: null,
      });
    }
  }

  // Stripe keeps status 'active' when pause_collection is first set (the status
  // changes to 'paused' only at the next billing cycle), so derive the paused
  // state from the open pause event rather than the DB status. Ended
  // subscriptions ignore open pause events and keep their terminal status.
  const hasOpenPause =
    !isStripeSubscriptionEnded(selected.status) && selected.openPauseEventId != null;
  const resumesAt =
    hasOpenPause && selected.openPauseResumesAt
      ? normalizeTimestampToIso(selected.openPauseResumesAt)
      : null;

  return toKiloPassSubscriptionState(selected, {
    status: hasOpenPause ? 'paused' : selected.status,
    cancelAtPeriodEnd: selected.cancelAtPeriodEnd,
    resumesAt,
  });
}

export async function getKiloPassStateForUser(
  db: DrizzleConnection,
  kiloUserId: string,
  options: { forUpdate?: boolean } = {}
): Promise<KiloPassSubscriptionState | null> {
  let selected: KiloPassSubscriptionRowWithDetails;

  if (options.forUpdate) {
    // Lock the subscription rows without joining dependent tables. Under READ
    // COMMITTED a single FOR UPDATE statement keeps its pre-lock snapshot for
    // outer-joined tables while it waits on a concurrent writer, hiding pause
    // events and store purchases that writer committed. Read them in the
    // statement after the lock.
    const lockedSubscriptions = await db
      .select(subscriptionStateSelection)
      .from(kilo_pass_subscriptions)
      .where(eq(kilo_pass_subscriptions.kilo_user_id, kiloUserId))
      .for('update');
    const locked = pickKiloPassSubscriptionForProjection(lockedSubscriptions);
    if (!locked) return null;

    // Ended Stripe subscriptions ignore open pause events and have no store
    // purchases, so the locked row is all the projection needs.
    if (
      !isStoreManagedProvider(locked.paymentProvider) &&
      isStripeSubscriptionEnded(locked.status)
    ) {
      return toKiloPassSubscriptionState(locked, {
        status: locked.status,
        cancelAtPeriodEnd: locked.cancelAtPeriodEnd,
        resumesAt: null,
      });
    }

    const [lockedWithDetails] = await selectSubscriptionsWithDetails(db)
      .where(eq(kilo_pass_subscriptions.id, locked.subscriptionId))
      .limit(1);
    if (!lockedWithDetails) return null;
    selected = lockedWithDetails;
  } else {
    const subscriptions = await selectSubscriptionsWithDetails(db).where(
      eq(kilo_pass_subscriptions.kilo_user_id, kiloUserId)
    );
    const nonLocked = pickKiloPassSubscriptionForProjection(subscriptions);
    if (!nonLocked) return null;
    selected = nonLocked;
  }

  return projectKiloPassSubscriptionState(selected);
}

/**
 * Projects the Kilo Pass subscription state for each user in one batched read.
 * Users without a subscription are absent from the map. Each entry matches what
 * `getKiloPassStateForUser` returns for that user.
 */
export async function getKiloPassStatesForUsers(
  db: DrizzleConnection,
  kiloUserIds: readonly string[]
): Promise<Map<string, KiloPassSubscriptionState>> {
  const states = new Map<string, KiloPassSubscriptionState>();
  const uniqueUserIds = [...new Set(kiloUserIds)];
  if (uniqueUserIds.length === 0) return states;

  const subscriptions = await selectSubscriptionsWithDetails(db).where(
    inArray(kilo_pass_subscriptions.kilo_user_id, uniqueUserIds)
  );
  const subscriptionsByUser = new Map<string, KiloPassSubscriptionRowWithDetails[]>();
  for (const subscription of subscriptions) {
    const existing = subscriptionsByUser.get(subscription.kiloUserId);
    if (existing) {
      existing.push(subscription);
    } else {
      subscriptionsByUser.set(subscription.kiloUserId, [subscription]);
    }
  }

  for (const [kiloUserId, userSubscriptions] of subscriptionsByUser) {
    const selected = pickKiloPassSubscriptionForProjection(userSubscriptions);
    if (selected) {
      states.set(kiloUserId, projectKiloPassSubscriptionState(selected));
    }
  }
  return states;
}
