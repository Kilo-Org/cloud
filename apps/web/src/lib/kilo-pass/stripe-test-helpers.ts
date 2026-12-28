import type Stripe from 'stripe';
import type { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';

export function ensureKiloPassStripePriceIdEnv(): void {
  // These env vars are required at module-load time by [`getKnownStripePriceIdsForKiloPass()`](src/lib/kilo-pass/stripe-price-ids.server.ts:24).
  // If the host env already provides them, don't overwrite.
  process.env.STRIPE_KILO_PASS_TIER_19_MONTHLY_PRICE_ID ||= 'price_test_kilo_pass_tier_19_monthly';
  process.env.STRIPE_KILO_PASS_TIER_19_YEARLY_PRICE_ID ||= 'price_test_kilo_pass_tier_19_yearly';
  process.env.STRIPE_KILO_PASS_TIER_49_MONTHLY_PRICE_ID ||= 'price_test_kilo_pass_tier_49_monthly';
  process.env.STRIPE_KILO_PASS_TIER_49_YEARLY_PRICE_ID ||= 'price_test_kilo_pass_tier_49_yearly';
  process.env.STRIPE_KILO_PASS_TIER_199_MONTHLY_PRICE_ID ||=
    'price_test_kilo_pass_tier_199_monthly';
  process.env.STRIPE_KILO_PASS_TIER_199_YEARLY_PRICE_ID ||= 'price_test_kilo_pass_tier_199_yearly';
}

export function kiloPassMetadata(params: {
  kiloUserId: string;
  tier: KiloPassTier;
  cadence: KiloPassCadence;
  kiloPassScheduledChangeId?: string;
}): Stripe.Metadata {
  return {
    type: 'kilo-pass',
    kiloUserId: params.kiloUserId,
    tier: params.tier,
    cadence: params.cadence,
    ...(params.kiloPassScheduledChangeId
      ? { kiloPassScheduledChangeId: params.kiloPassScheduledChangeId }
      : {}),
  };
}

export function makeStripeSubscription(params: {
  id: string;
  start_date_seconds: number;
  metadata: Stripe.Metadata;
  status?: Stripe.Subscription.Status;
  cancel_at_period_end?: boolean;
  ended_at_seconds?: number | null;
  canceled_at_seconds?: number | null;
}): Stripe.Subscription {
  return {
    id: params.id,
    object: 'subscription',
    start_date: params.start_date_seconds,
    metadata: params.metadata,
    status: params.status ?? 'active',
    cancel_at_period_end: params.cancel_at_period_end ?? false,
    ended_at: params.ended_at_seconds ?? null,
    canceled_at: params.canceled_at_seconds ?? null,
    items: { object: 'list', data: [], has_more: false, url: '/v1/subscription_items' },
    // Everything else is irrelevant for our handler.
  } as unknown as Stripe.Subscription;
}
