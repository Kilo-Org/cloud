import 'server-only';

import { organization_seats_purchases, type BillingCycle } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import {
  isSeatLineItem,
  SEAT_PRICE_IDS,
} from '@kilocode/web-shared/lib/organizations/stripe-seat-line-items';
import { and, desc, eq } from 'drizzle-orm';
import Stripe from 'stripe';

export const ACTIVE_SEAT_SUBSCRIPTION_CACHE_MAX_ENTRIES = 500;
export const ACTIVE_SEAT_SUBSCRIPTION_CACHE_TTL_MS = 60_000;
export const KILO_PASS_SEAT_SUBSCRIPTION_REQUIRED_MESSAGE =
  'Kilo Pass for Organizations is added to a paid seat subscription. Subscribe to seats first, then add Kilo Pass.';

export class OrganizationKiloPassSeatSubscriptionRequiredError extends Error {
  constructor() {
    super('An active organization seat subscription is required');
    this.name = 'OrganizationKiloPassSeatSubscriptionRequiredError';
  }
}

type ActiveKiloPassSeatSubscription = {
  purchase: {
    subscriptionId: string;
    cadence: BillingCycle;
    renewalAt: string;
    paidSeatCount: number;
  };
  stripe: Stripe;
  subscription: Stripe.Subscription;
};

export type KiloPassSeatPurchaseSnapshot = {
  seatItem: Stripe.SubscriptionItem;
  cadence: BillingCycle;
  renewalAt: string;
  paidSeatCount: number;
  period: { start: Date; end: Date };
};

function intervalToCadence(interval: Stripe.Price.Recurring.Interval | undefined): BillingCycle {
  if (interval === 'year') return 'yearly';
  return 'monthly';
}

export function periodForItem(item: Stripe.SubscriptionItem) {
  if (!item.current_period_start || !item.current_period_end)
    throw new Error(`Organization Kilo Pass item ${item.id} has no billing period`);
  return {
    start: new Date(item.current_period_start * 1000),
    end: new Date(item.current_period_end * 1000),
  };
}

export function findPaidSeatItem(
  subscription: Stripe.Subscription
): Stripe.SubscriptionItem | undefined {
  return subscription.items.data.find(
    item =>
      SEAT_PRICE_IDS.has(item.price.id) ||
      (isSeatLineItem(item) && (item.price.unit_amount ?? 0) > 0)
  );
}

export function paidSeatItem(subscription: Stripe.Subscription) {
  const item = findPaidSeatItem(subscription) ?? subscription.items.data.find(isSeatLineItem);
  if (!item) throw new Error(`Subscription ${subscription.id} has no seat item`);
  return item;
}

/** Derive the active paid-seat snapshot from the live Stripe seat line items. */
export function seatPurchaseSnapshot(
  subscription: Stripe.Subscription
): KiloPassSeatPurchaseSnapshot {
  const seatItem = paidSeatItem(subscription);
  const period = periodForItem(seatItem);
  return {
    seatItem,
    cadence: intervalToCadence(seatItem.price.recurring?.interval),
    renewalAt: period.end.toISOString(),
    paidSeatCount: subscription.items.data
      .filter(isSeatLineItem)
      .reduce((total, item) => total + (item.quantity ?? 0), 0),
    period,
  };
}

type CacheEntry = {
  value: ActiveKiloPassSeatSubscription | null;
  expiresAt: number;
};

type InFlightLookup = {
  promise: Promise<ActiveKiloPassSeatSubscription | null>;
};

const MISSING_STRIPE_SUBSCRIPTION = Symbol('missing_stripe_subscription');

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlightLookup>();
let generation = 0;

function storeCacheEntry(
  organizationId: string,
  value: ActiveKiloPassSeatSubscription | null
): void {
  cache.delete(organizationId);
  cache.set(organizationId, {
    value,
    expiresAt: Date.now() + ACTIVE_SEAT_SUBSCRIPTION_CACHE_TTL_MS,
  });
  while (cache.size > ACTIVE_SEAT_SUBSCRIPTION_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function loadActiveKiloPassSeatSubscription(
  organizationId: string
): Promise<ActiveKiloPassSeatSubscription | null | typeof MISSING_STRIPE_SUBSCRIPTION> {
  const [purchase] = await db
    .select({
      subscriptionId: organization_seats_purchases.subscription_stripe_id,
    })
    .from(organization_seats_purchases)
    .where(
      and(
        eq(organization_seats_purchases.organization_id, organizationId),
        eq(organization_seats_purchases.subscription_status, 'active')
      )
    )
    .orderBy(
      desc(organization_seats_purchases.starts_at),
      desc(organization_seats_purchases.created_at)
    )
    .limit(1);
  if (!purchase) return null;

  const stripe = await getStripeClient();
  try {
    const subscription = await stripe.subscriptions.retrieve(purchase.subscriptionId);
    if (subscription.status !== 'active' || subscription.ended_at) return null;

    const snapshot = seatPurchaseSnapshot(subscription);
    return {
      purchase: {
        subscriptionId: purchase.subscriptionId,
        cadence: snapshot.cadence,
        renewalAt: snapshot.renewalAt,
        paidSeatCount: snapshot.paidSeatCount,
      },
      stripe,
      subscription,
    };
  } catch (error) {
    if (
      error instanceof Stripe.errors.StripeInvalidRequestError &&
      error.code === 'resource_missing'
    ) {
      return MISSING_STRIPE_SUBSCRIPTION;
    }
    throw error;
  }
}

export function getActiveKiloPassSeatSubscription(
  organizationId: string,
  options: { bypassCache?: boolean } = {}
): Promise<ActiveKiloPassSeatSubscription | null> {
  if (options.bypassCache) {
    return loadActiveKiloPassSeatSubscription(organizationId).then(value =>
      value === MISSING_STRIPE_SUBSCRIPTION ? null : value
    );
  }

  const cached = cache.get(organizationId);
  if (cached) {
    if (cached.expiresAt > Date.now()) {
      cache.delete(organizationId);
      cache.set(organizationId, cached);
      return Promise.resolve(cached.value);
    }
    cache.delete(organizationId);
  }

  const existing = inFlight.get(organizationId);
  if (existing) return existing.promise;

  const startedGeneration = generation;
  const entry: InFlightLookup = {
    promise: Promise.resolve(null),
  };
  const promise = (async () => {
    try {
      const loaded = await loadActiveKiloPassSeatSubscription(organizationId);
      if (loaded === MISSING_STRIPE_SUBSCRIPTION) return null;
      if (generation === startedGeneration && inFlight.get(organizationId) === entry) {
        storeCacheEntry(organizationId, loaded);
      }
      return loaded;
    } finally {
      if (inFlight.get(organizationId) === entry) inFlight.delete(organizationId);
    }
  })();
  entry.promise = promise;
  inFlight.set(organizationId, entry);
  return promise;
}

/** Clear all cached seat subscription lookups. */
export function clearActiveKiloPassSeatSubscriptionCache(): void {
  generation += 1;
  cache.clear();
  inFlight.clear();
}

/** Invalidate one organization after a seat subscription event or dispute enforcement commits. */
export function invalidateActiveKiloPassSeatSubscriptionCache(organizationId: string): void {
  generation += 1;
  cache.delete(organizationId);
  inFlight.delete(organizationId);
}
