import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { getKiloPassStateForUser } from '@kilocode/web-shared/lib/kilo-pass/state';
import { isStripeSubscriptionEnded } from '@kilocode/web-shared/lib/kilo-pass/stripe-subscription-status';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import type { CheckoutSessionLike } from '@kilocode/web-shared/lib/service-fees/checkout';
import { TRPCError } from '@trpc/server';
import { sql } from 'drizzle-orm';
import type Stripe from 'stripe';

/** A session handed to `onSession`, carrying whichever charged amount the caller knows. */
export type KiloPassCheckoutSessionForReport = CheckoutSessionLike & {
  /** The amount the caller already resolved (for example a price); preferred when present. */
  amountCents?: number;
  /** Stripe's `amount_total` when the session carries it (a reused session does). */
  amount_total?: number | null;
};

type CreateOrReuseKiloPassCheckoutSessionParams = {
  userId: string;
  stripeCustomerId: string;
  metadata: Stripe.MetadataParam;
  /** Creates the checkout session, inside the helper's transaction. */
  createSession: (tx: DrizzleTransaction) => Promise<KiloPassCheckoutSessionForReport>;
  /**
   * Runs inside the same transaction for the session that will be charged, whether it was created
   * or reused, so a durable report (for example a bouncer `charge.attempted`) commits atomically
   * with the checkout decision and is idempotent across a reuse.
   */
  onSession?: (tx: DrizzleTransaction, session: KiloPassCheckoutSessionForReport) => Promise<void>;
};

const STRIPE_CHECKOUT_TIMEOUT_MS = 10_000;
const MAX_STRIPE_PAGES = 3;
const PRODUCT_METADATA_KEYS = [
  'tier',
  'cadence',
  'kiloclawHostingPlan',
  'kiloclawInstanceId',
  'kiloclawPriceVersion',
  'paid_credit_policy',
] as const;

export async function createOrReuseKiloPassCheckoutSession(
  params: CreateOrReuseKiloPassCheckoutSessionParams
): Promise<{ url: string | null }> {
  return db.transaction(async tx => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`kilo-pass:checkout:${params.userId}`}, 0))`
    );

    const existing = await getKiloPassStateForUser(tx, params.userId);
    if (existing && !isStripeSubscriptionEnded(existing.status)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'You already have an active Kilo Pass subscription.',
      });
    }

    const stripe = await getStripeClient();
    const isUserKiloPassSession = (session: Stripe.Checkout.Session) =>
      session.metadata?.type === 'kilo-pass' && session.metadata.kiloUserId === params.userId;
    const matchesRequestedProduct = (session: Stripe.Checkout.Session) =>
      PRODUCT_METADATA_KEYS.every(key => session.metadata?.[key] === params.metadata[key]);
    let checkoutCursor: string | undefined;
    let checkoutPageCount = 0;
    do {
      const openSessions = await stripe.checkout.sessions.list(
        {
          customer: params.stripeCustomerId,
          status: 'open',
          limit: 100,
          ...(checkoutCursor ? { starting_after: checkoutCursor } : {}),
        },
        { timeout: STRIPE_CHECKOUT_TIMEOUT_MS }
      );
      checkoutPageCount++;
      for (const session of openSessions.data.filter(isUserKiloPassSession)) {
        if (matchesRequestedProduct(session) && typeof session.url === 'string') {
          await params.onSession?.(tx, session);
          return { url: session.url };
        }
        await stripe.checkout.sessions.expire(session.id, {
          timeout: STRIPE_CHECKOUT_TIMEOUT_MS,
        });
      }
      checkoutCursor =
        openSessions.has_more && checkoutPageCount < MAX_STRIPE_PAGES
          ? openSessions.data.at(-1)?.id
          : undefined;
    } while (checkoutCursor);

    let subscriptionCursor: string | undefined;
    let hasLiveStripeSubscription = false;
    let subscriptionPageCount = 0;
    do {
      const subscriptions = await stripe.subscriptions.list(
        {
          customer: params.stripeCustomerId,
          status: 'all',
          limit: 100,
          ...(subscriptionCursor ? { starting_after: subscriptionCursor } : {}),
        },
        { timeout: STRIPE_CHECKOUT_TIMEOUT_MS }
      );
      subscriptionPageCount++;
      hasLiveStripeSubscription = subscriptions.data.some(
        subscription =>
          subscription.metadata.type === 'kilo-pass' &&
          subscription.metadata.kiloUserId === params.userId &&
          !isStripeSubscriptionEnded(subscription.status)
      );
      subscriptionCursor =
        !hasLiveStripeSubscription &&
        subscriptions.has_more &&
        subscriptionPageCount < MAX_STRIPE_PAGES
          ? subscriptions.data.at(-1)?.id
          : undefined;
    } while (subscriptionCursor);

    if (hasLiveStripeSubscription) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'You already have an active Kilo Pass subscription.',
      });
    }

    const session = await params.createSession(tx);
    await params.onSession?.(tx, session);
    return { url: typeof session.url === 'string' ? session.url : null };
  });
}
