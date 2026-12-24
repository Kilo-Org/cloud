import { randomUUID } from 'node:crypto';

import { checkoutLockPool, db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { getKiloPassStateForUser } from '@kilocode/web-shared/lib/kilo-pass/state';
import { isStripeSubscriptionEnded } from '@kilocode/web-shared/lib/kilo-pass/stripe-subscription-status';
import { getKiloPassPriceMetadataForId } from '@kilocode/web-shared/lib/kilo-pass/stripe-price-ids.server';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import type { CheckoutSessionLike } from '@kilocode/web-shared/lib/service-fees/checkout';
import { checkoutSessionMatchesProductMetadata } from '@/lib/kilo-pass/checkout-metadata';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { kiloPassCheckoutLockRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { TRPCError } from '@trpc/server';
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

const ACTIVE_SUBSCRIPTION_MESSAGE = 'You already have an active Kilo Pass subscription.';
const UNPAID_INVOICE_SUBSCRIPTION_MESSAGE =
  'Your existing Kilo Pass subscription has an unpaid invoice. Update your payment method or cancel it before starting a new subscription.';
const UNPAID_INCOMPLETE_SUBSCRIPTION_MESSAGE =
  'Your existing Kilo Pass subscription has an unpaid invoice. Finish payment in Stripe before starting a new subscription.';
const CHECKOUT_ELIGIBILITY_UNVERIFIED_MESSAGE =
  'Unable to verify your existing Kilo Pass subscriptions. Please try again.';
// The tRPC route that serves checkout sets maxDuration = 800, so the lock must outlive it:
// a run killed without releasing the lock frees it when the TTL ends.
const CHECKOUT_LOCK_TTL_MS = 900_000;
const CHECKOUT_LOCK_WAIT_TIMEOUT_MS = 30_000;
const CHECKOUT_LOCK_RETRY_INTERVAL_MS = 50;

const checkoutAdvisoryLockKey = (userId: string) => `kilo-pass:checkout:${userId}`;

function checkoutLockTimeoutError(): TRPCError {
  return new TRPCError({
    code: 'BAD_REQUEST',
    message: 'A Kilo Pass checkout is already in progress. Please try again.',
  });
}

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

async function withProcessCheckoutLock<T>(
  userId: string,
  deadline: number,
  run: () => Promise<T>
): Promise<T> {
  const previous = checkoutLockTails.get(userId);
  const gate = Promise.withResolvers<void>();
  const tail = (previous ?? Promise.resolve()).then(() => gate.promise);
  checkoutLockTails.set(userId, tail);
  void tail.then(() => {
    if (checkoutLockTails.get(userId) === tail) {
      checkoutLockTails.delete(userId);
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (previous) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw checkoutLockTimeoutError();
      const waited = await Promise.race([
        previous.then(() => true),
        new Promise<false>(resolve => {
          timer = setTimeout(() => resolve(false), remaining);
        }),
      ]);
      if (!waited) throw checkoutLockTimeoutError();
    }
    return await run();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    gate.resolve();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function withDbCheckoutLock<T>(
  userId: string,
  deadline: number,
  run: () => Promise<T>
): Promise<T> {
  const key = checkoutAdvisoryLockKey(userId);
  // Use the dedicated lock pool: the advisory lock is held across external Stripe calls,
  // and a primary-pool connection would starve the checkout's own queries and commit.
  const client = await checkoutLockPool.connect();
  let acquired = false;
  try {
    for (;;) {
      const result = await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
        [key]
      );
      if (result.rows[0]?.locked) {
        acquired = true;
        break;
      }
      if (Date.now() >= deadline) throw checkoutLockTimeoutError();
      await sleep(CHECKOUT_LOCK_RETRY_INTERVAL_MS);
    }
    return await run();
  } finally {
    let destroyConnection = false;
    if (acquired) {
      try {
        await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]);
      } catch {
        // Returning a session with the lock still held would leak it; drop the connection.
        destroyConnection = true;
      }
    }
    if (destroyConnection) {
      client.release(true);
    } else {
      client.release();
    }
  }
}

async function withRedisCheckoutLock<T>(
  userId: string,
  deadline: number,
  run: () => Promise<T>
): Promise<T> {
  const redis = await getRedisClient().catch(() => null);
  if (!redis) return withDbCheckoutLock(userId, deadline, run);

  const key = kiloPassCheckoutLockRedisKey(userId);
  const token = randomUUID();
  let lockMayBeHeld = false;
  try {
    for (;;) {
      let acquired: number;
      try {
        acquired = Number(
          await redis.eval(ACQUIRE_CHECKOUT_LOCK_SCRIPT, [key], [token, CHECKOUT_LOCK_TTL_MS])
        );
      } catch {
        // The SET may have been applied before the failure, so keep the token through `run`;
        // the database advisory lock serializes this request with every other checkout path.
        lockMayBeHeld = true;
        return await withDbCheckoutLock(userId, deadline, run);
      }
      if (acquired === 1) {
        lockMayBeHeld = true;
        break;
      }
      if (Date.now() >= deadline) throw checkoutLockTimeoutError();
      await sleep(CHECKOUT_LOCK_RETRY_INTERVAL_MS);
    }
    // A request whose Redis call failed falls back to the database advisory lock alone, so a
    // Redis-lock holder must take that same database lock for the whole run to exclude it
    // during the Stripe calls rather than only at commit.
    return await withDbCheckoutLock(userId, deadline, run);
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
      message: subscriptionGuardMessage(existing.status),
    });
  }
}

function subscriptionGuardMessage(status: string): string {
  if (status === 'incomplete') return UNPAID_INCOMPLETE_SUBSCRIPTION_MESSAGE;
  if (status === 'past_due') return UNPAID_INVOICE_SUBSCRIPTION_MESSAGE;
  return ACTIVE_SUBSCRIPTION_MESSAGE;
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
    (error.message === ACTIVE_SUBSCRIPTION_MESSAGE ||
      error.message === UNPAID_INVOICE_SUBSCRIPTION_MESSAGE ||
      error.message === UNPAID_INCOMPLETE_SUBSCRIPTION_MESSAGE)
  );
}

function checkoutEligibilityUnverifiedError(): TRPCError {
  return new TRPCError({
    code: 'BAD_REQUEST',
    message: CHECKOUT_ELIGIBILITY_UNVERIFIED_MESSAGE,
  });
}

async function createOrReuseKiloPassCheckoutSessionLocked(
  params: CreateOrReuseKiloPassCheckoutSessionParams
): Promise<{ url: string | null }> {
  await assertNoActiveSubscription(db, params.userId);

  const commitSession = async (session: KiloPassCheckoutSessionForReport) => {
    await db.transaction(async tx => {
      await assertNoActiveSubscription(tx, params.userId);
      await params.onSession?.(tx, session);
    });
    return { url: typeof session.url === 'string' ? session.url : null };
  };

  const stripe = await getStripeClient();
  const isUserKiloPassSession = (session: Stripe.Checkout.Session) =>
    session.metadata?.type === 'kilo-pass' && session.metadata.kiloUserId === params.userId;
  const matchesRequestedProduct = (session: Stripe.Checkout.Session) =>
    checkoutSessionMatchesProductMetadata(session.metadata, params.metadata);
  // Metadata names the product but not its price, so a session opened before a
  // price change still matches it. The pass is always the first line item.
  const hasCurrentPrice = async (session: Stripe.Checkout.Session) => {
    const { data } = await stripe.checkout.sessions.listLineItems(
      session.id,
      { limit: 1 },
      { timeout: STRIPE_CHECKOUT_TIMEOUT_MS }
    );
    const [passItem] = data;
    if (!passItem) return false;
    const price = getKiloPassPriceMetadataForId(passItem.price?.id);
    return price?.tier === params.metadata.tier && price?.cadence === params.metadata.cadence;
  };
  let checkoutCursor: string | undefined;
  let checkoutPageCount = 0;
  let reusableSession: Stripe.Checkout.Session | undefined;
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
      if (
        !reusableSession &&
        matchesRequestedProduct(session) &&
        typeof session.url === 'string' &&
        (await hasCurrentPrice(session))
      ) {
        reusableSession = session;
        continue;
      }
      await expireCheckoutSession(stripe, session.id);
    }
    if (!openSessions.has_more) {
      checkoutCursor = undefined;
    } else {
      const lastSessionId = openSessions.data.at(-1)?.id;
      if (checkoutPageCount >= MAX_STRIPE_PAGES || !lastSessionId) {
        throw checkoutEligibilityUnverifiedError();
      }
      checkoutCursor = lastSessionId;
    }
  } while (checkoutCursor);

  let subscriptionCursor: string | undefined;
  let liveStripeSubscriptionStatus: Stripe.Subscription.Status | null = null;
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
    const liveSubscription = subscriptions.data.find(
      subscription =>
        subscription.metadata.type === 'kilo-pass' &&
        subscription.metadata.kiloUserId === params.userId &&
        !isStripeSubscriptionEnded(subscription.status)
    );
    liveStripeSubscriptionStatus = liveSubscription?.status ?? null;
    if (liveStripeSubscriptionStatus || !subscriptions.has_more) {
      subscriptionCursor = undefined;
    } else {
      const lastSubscriptionId = subscriptions.data.at(-1)?.id;
      if (subscriptionPageCount >= MAX_STRIPE_PAGES || !lastSubscriptionId) {
        throw checkoutEligibilityUnverifiedError();
      }
      subscriptionCursor = lastSubscriptionId;
    }
  } while (subscriptionCursor);

  if (liveStripeSubscriptionStatus) {
    if (reusableSession) {
      await expireCheckoutSession(stripe, reusableSession.id).catch(() => undefined);
    }
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: subscriptionGuardMessage(liveStripeSubscriptionStatus),
    });
  }

  if (reusableSession) {
    return commitSession(reusableSession);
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
  const deadline = Date.now() + CHECKOUT_LOCK_WAIT_TIMEOUT_MS;
  return withProcessCheckoutLock(params.userId, deadline, () =>
    withRedisCheckoutLock(params.userId, deadline, () =>
      createOrReuseKiloPassCheckoutSessionLocked(params)
    )
  );
}
