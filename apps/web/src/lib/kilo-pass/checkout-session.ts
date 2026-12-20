import { randomUUID } from 'node:crypto';

import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { getKiloPassStateForUser } from '@kilocode/web-shared/lib/kilo-pass/state';
import { isStripeSubscriptionEnded } from '@kilocode/web-shared/lib/kilo-pass/stripe-subscription-status';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import type { CheckoutSessionLike } from '@kilocode/web-shared/lib/service-fees/checkout';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { kiloPassCheckoutLockRedisKey } from '@kilocode/web-shared/lib/redis-keys';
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
  /** Creates the checkout session. Runs outside any database transaction or advisory lock. */
  createSession: () => Promise<KiloPassCheckoutSessionForReport>;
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

const ACTIVE_SUBSCRIPTION_MESSAGE = 'You already have an active Kilo Pass subscription.';
const CHECKOUT_LOCK_TTL_MS = 120_000;
const CHECKOUT_LOCK_WAIT_TIMEOUT_MS = 30_000;
const CHECKOUT_LOCK_RETRY_INTERVAL_MS = 50;

// Takes the lock, or confirms this request already holds it. The Upstash client retries a
// request whose connection dropped, and a retry of a `SET NX` that was already applied
// would otherwise read as another request holding the lock.
const ACQUIRE_CHECKOUT_LOCK_SCRIPT = `
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then
  return 1
end
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return 1
end
return 0
`;

// Deletes the lock only while this request still owns it, so a request that outlived its TTL
// cannot release the lock a later request holds.
const RELEASE_CHECKOUT_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

const checkoutLockTails = new Map<string, Promise<void>>();

async function withProcessCheckoutLock<T>(userId: string, run: () => Promise<T>): Promise<T> {
  const previous = checkoutLockTails.get(userId);
  const gate = Promise.withResolvers<void>();
  const tail = (previous ?? Promise.resolve()).then(() => gate.promise);
  checkoutLockTails.set(userId, tail);
  try {
    await (previous ?? Promise.resolve());
    return await run();
  } finally {
    gate.resolve();
    if (checkoutLockTails.get(userId) === tail) {
      checkoutLockTails.delete(userId);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function withRedisCheckoutLock<T>(userId: string, run: () => Promise<T>): Promise<T> {
  const redis = await getRedisClient().catch(() => null);
  if (!redis) return run();

  const key = kiloPassCheckoutLockRedisKey(userId);
  const token = randomUUID();
  let lockMayBeHeld = false;
  try {
    const deadline = Date.now() + CHECKOUT_LOCK_WAIT_TIMEOUT_MS;
    for (;;) {
      let acquired: number;
      try {
        acquired = Number(
          await redis.eval(ACQUIRE_CHECKOUT_LOCK_SCRIPT, [key], [token, CHECKOUT_LOCK_TTL_MS])
        );
      } catch {
        // The SET may have been applied before the failure, so keep the lock through `run`
        // rather than releasing it while the work is still in flight.
        lockMayBeHeld = true;
        return await run();
      }
      if (acquired === 1) {
        lockMayBeHeld = true;
        break;
      }
      if (Date.now() >= deadline) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'A Kilo Pass checkout is already in progress. Please try again.',
        });
      }
      await sleep(CHECKOUT_LOCK_RETRY_INTERVAL_MS);
    }
    return await run();
  } finally {
    if (lockMayBeHeld) {
      try {
        await redis.eval(RELEASE_CHECKOUT_LOCK_SCRIPT, [key], [token]);
      } catch {
        // The TTL releases it.
      }
    }
  }
}

async function assertNoActiveSubscription(
  connection: Parameters<typeof getKiloPassStateForUser>[0],
  userId: string
): Promise<void> {
  const existing = await getKiloPassStateForUser(connection, userId);
  if (existing && !isStripeSubscriptionEnded(existing.status)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: ACTIVE_SUBSCRIPTION_MESSAGE,
    });
  }
}

function isStripeCheckoutSessionClosedError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if (
    'code' in error &&
    (error.code === 'resource_missing' || error.code === 'checkout_session_expired')
  ) {
    return true;
  }
  if (!('message' in error) || typeof error.message !== 'string') return false;
  const message = error.message.toLowerCase();
  return (
    message.includes('already expired') ||
    message.includes('status: expired') ||
    message.includes('status: complete') ||
    message.includes('only open sessions can be expired')
  );
}

async function expireCheckoutSession(
  stripe: Awaited<ReturnType<typeof getStripeClient>>,
  sessionId: string
): Promise<void> {
  try {
    await stripe.checkout.sessions.expire(sessionId, { timeout: STRIPE_CHECKOUT_TIMEOUT_MS });
  } catch (error) {
    if (!isStripeCheckoutSessionClosedError(error)) throw error;
  }
}

function isActiveSubscriptionError(error: unknown): boolean {
  return (
    error instanceof TRPCError &&
    error.code === 'BAD_REQUEST' &&
    error.message === ACTIVE_SUBSCRIPTION_MESSAGE
  );
}

async function createOrReuseKiloPassCheckoutSessionLocked(
  params: CreateOrReuseKiloPassCheckoutSessionParams
): Promise<{ url: string | null }> {
  await assertNoActiveSubscription(db, params.userId);

  const commitSession = async (session: KiloPassCheckoutSessionForReport) => {
    await db.transaction(async tx => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`kilo-pass:checkout:${params.userId}`}, 0))`
      );
      await assertNoActiveSubscription(tx, params.userId);
      await params.onSession?.(tx, session);
    });
    return { url: typeof session.url === 'string' ? session.url : null };
  };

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
        return commitSession(session);
      }
      await expireCheckoutSession(stripe, session.id);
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
      message: ACTIVE_SUBSCRIPTION_MESSAGE,
    });
  }

  const session = await params.createSession();
  try {
    return await commitSession(session);
  } catch (error) {
    if (isActiveSubscriptionError(error)) {
      // An active subscription appeared while the Stripe session was being created. Do not
      // leave the newly created session open after rejecting the checkout.
      await expireCheckoutSession(stripe, session.id).catch(() => undefined);
    }
    throw error;
  }
}

export async function createOrReuseKiloPassCheckoutSession(
  params: CreateOrReuseKiloPassCheckoutSessionParams
): Promise<{ url: string | null }> {
  return withProcessCheckoutLock(params.userId, () =>
    withRedisCheckoutLock(params.userId, () => createOrReuseKiloPassCheckoutSessionLocked(params))
  );
}
