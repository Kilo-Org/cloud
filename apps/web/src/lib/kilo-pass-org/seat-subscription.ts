import 'server-only';

import { organization_seats_purchases, type BillingCycle } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { and, desc, eq } from 'drizzle-orm';
import Stripe from 'stripe';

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

export async function getActiveKiloPassSeatSubscription(
  organizationId: string
): Promise<ActiveKiloPassSeatSubscription | null> {
  // Seat purchases are webhook snapshots. A late event can describe an older billing period.
  const [purchase] = await db
    .select({
      subscriptionId: organization_seats_purchases.subscription_stripe_id,
      cadence: organization_seats_purchases.billing_cycle,
      renewalAt: organization_seats_purchases.expires_at,
      paidSeatCount: organization_seats_purchases.seat_count,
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

    return { purchase, stripe, subscription };
  } catch (error) {
    if (
      error instanceof Stripe.errors.StripeInvalidRequestError &&
      error.code === 'resource_missing'
    ) {
      return null;
    }
    throw error;
  }
}
