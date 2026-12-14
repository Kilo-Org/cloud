/**
 * Read-only pre-release audit: can active Stripe-managed Personal Kilo Pass and
 * self-service org Kilo Pass subscriptions be classified for service-fee invoices?
 *
 * Usage:
 *   pnpm --filter web script:run service-fees kilo-pass-classification-audit
 *
 * This script never creates, updates, or deletes Stripe or database records.
 */

import { and, eq, inArray } from 'drizzle-orm';
import type Stripe from 'stripe';
import { kilo_pass_org_agreements, kilo_pass_subscriptions } from '@kilocode/db/schema';
import { KiloPassOrgPurchaseChannel, KiloPassPaymentProvider } from '@kilocode/db/schema-types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { SEAT_PRODUCT_IDS } from '@kilocode/web-shared/lib/organizations/stripe-seat-line-items';
import { getKnownStripePriceIdsForKiloPass } from '@kilocode/web-shared/lib/kilo-pass/stripe-price-ids.server';
import {
  auditKiloPassClassifications,
  LIVE_ORG_KILO_PASS_STATES,
  LIVE_PERSONAL_KILO_PASS_STATUSES,
  type KiloPassClassificationAuditStore,
  type StripeSubscriptionSnapshot,
} from '@/lib/service-fees/kilo-pass-classification-audit';
import { assertServiceFeeAuditReadOnly } from '@/lib/service-fees/read-only';
import type { ScriptOutcome } from '@/scripts/lib/script-outcome';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';

export function createDatabaseKiloPassClassificationStore(): KiloPassClassificationAuditStore {
  return {
    async listPersonalRows() {
      return db
        .select({
          id: kilo_pass_subscriptions.id,
          kiloUserId: kilo_pass_subscriptions.kilo_user_id,
          stripeSubscriptionId: kilo_pass_subscriptions.stripe_subscription_id,
          status: kilo_pass_subscriptions.status,
          tier: kilo_pass_subscriptions.tier,
          cadence: kilo_pass_subscriptions.cadence,
        })
        .from(kilo_pass_subscriptions)
        .where(
          and(
            eq(kilo_pass_subscriptions.payment_provider, KiloPassPaymentProvider.Stripe),
            inArray(kilo_pass_subscriptions.status, [...LIVE_PERSONAL_KILO_PASS_STATUSES])
          )
        );
    },
    async listOrganizationRows() {
      return db
        .select({
          id: kilo_pass_org_agreements.id,
          organizationId: kilo_pass_org_agreements.parent_organization_id,
          providerSubscriptionId: kilo_pass_org_agreements.provider_subscription_id,
          providerSeatAddOnItemId: kilo_pass_org_agreements.provider_seat_add_on_item_id,
          state: kilo_pass_org_agreements.state,
          purchaseChannel: kilo_pass_org_agreements.purchase_channel,
        })
        .from(kilo_pass_org_agreements)
        .where(
          and(
            eq(kilo_pass_org_agreements.purchase_channel, KiloPassOrgPurchaseChannel.SelfServe),
            inArray(kilo_pass_org_agreements.state, [...LIVE_ORG_KILO_PASS_STATES])
          )
        );
    },
  };
}

export async function retrieveStripeSubscriptionSnapshot(
  subscriptionId: string
): Promise<StripeSubscriptionSnapshot | null> {
  const stripe = await getStripeClient();
  try {
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    const items: Stripe.SubscriptionItem[] = [];
    let startingAfter: string | undefined;
    for (;;) {
      const page = await stripe.subscriptionItems.list({
        subscription: subscriptionId,
        limit: 100,
        expand: ['data.price'],
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      });
      items.push(...page.data);
      if (!page.has_more) break;
      const cursor = page.data.at(-1)?.id;
      if (!cursor) {
        throw new Error(
          `Stripe subscription ${subscriptionId} item page is marked has_more without a cursor`
        );
      }
      startingAfter = cursor;
    }
    return {
      id: subscription.id,
      status: subscription.status,
      metadata: subscription.metadata ?? {},
      items: items.map(item => ({
        id: item.id,
        priceId: item.price?.id ?? null,
        productId: productIdFromPrice(item.price?.product),
      })),
    };
  } catch (error) {
    if (isMissingStripeResource(error)) return null;
    throw error;
  }
}

export async function run(...args: string[]): Promise<ScriptOutcome | void> {
  assertServiceFeeAuditReadOnly(args);
  const report = await auditKiloPassClassifications({
    knownKiloPassPriceIds: new Set(getKnownStripePriceIdsForKiloPass()),
    seatProductIds: SEAT_PRODUCT_IDS,
    store: createDatabaseKiloPassClassificationStore(),
    retrieveSubscription: retrieveStripeSubscriptionSnapshot,
  });
  if (report.unclassifiableCount > 0) {
    return { exitCode: 1 };
  }
}

function productIdFromPrice(product: unknown): string | null {
  if (typeof product === 'string') return product;
  if (product && typeof product === 'object' && 'id' in product) {
    const id = product.id;
    return typeof id === 'string' ? id : null;
  }
  return null;
}

function isMissingStripeResource(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'resource_missing'
  );
}
