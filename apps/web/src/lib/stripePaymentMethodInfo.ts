import Stripe from 'stripe';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';

export type PaymentMethodInfo = {
  type: Stripe.PaymentMethod.Type;
  last4: string | null;
  brand: string | null;
  linkEmail: string | null;
  stripePaymentMethodId: string;
};

const PAYMENT_METHOD_INFO_TTL_MS = 60 * 1000;
const PAYMENT_METHOD_INFO_MAX_ENTRIES = 2000;

type PaymentMethodInfoEntry = { info: PaymentMethodInfo | null; expiresAt: number };

const paymentMethodInfoCache = new Map<string, PaymentMethodInfoEntry>();
const inflightPaymentMethodInfo = new Map<string, Promise<PaymentMethodInfo | null>>();

function clonePaymentMethodInfo(info: PaymentMethodInfo | null): PaymentMethodInfo | null {
  return info ? { ...info } : null;
}

function writeCachedPaymentMethodInfo(id: string, info: PaymentMethodInfo | null): void {
  if (paymentMethodInfoCache.has(id)) {
    paymentMethodInfoCache.delete(id);
  } else if (paymentMethodInfoCache.size >= PAYMENT_METHOD_INFO_MAX_ENTRIES) {
    // Map iteration follows insertion order, so the first key is the least recently used.
    const oldest = paymentMethodInfoCache.keys().next();
    if (!oldest.done) paymentMethodInfoCache.delete(oldest.value);
  }
  paymentMethodInfoCache.set(id, {
    info,
    expiresAt: Date.now() + PAYMENT_METHOD_INFO_TTL_MS,
  });
}

/**
 * Drops cached and in-flight payment method lookups, either for one payment method ID or for the
 * whole cache. In-flight requests started before the invalidation still settle for their callers,
 * but they cannot repopulate the cache with the previous answer.
 */
export function invalidatePaymentMethodInfoCache(stripePaymentMethodId?: string): void {
  if (stripePaymentMethodId === undefined) {
    paymentMethodInfoCache.clear();
    inflightPaymentMethodInfo.clear();
    return;
  }
  paymentMethodInfoCache.delete(stripePaymentMethodId);
  inflightPaymentMethodInfo.delete(stripePaymentMethodId);
}

async function fetchPaymentMethodInfo(
  stripePaymentMethodId: string
): Promise<PaymentMethodInfo | null> {
  const client = await getStripeClient();
  try {
    const paymentMethod = await client.paymentMethods.retrieve(stripePaymentMethodId);
    return {
      type: paymentMethod.type,
      last4: paymentMethod.card?.last4 ?? null,
      brand: paymentMethod.card?.brand ?? null,
      linkEmail: paymentMethod.link?.email ?? null,
      stripePaymentMethodId: paymentMethod.id,
    };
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

/**
 * Retrieves payment method info from Stripe for a given payment method ID.
 *
 * Results (including `resource_missing` null answers) are cached for a short bounded window and
 * concurrent lookups for the same ID share one request. Callers always receive a fresh object so
 * they cannot mutate the cached state.
 *
 * Returns null only when the id is null/undefined, or when Stripe reports the
 * resource is missing because the payment method was deleted. Every other
 * Stripe failure — authentication, rate limit, permissions, network — is
 * thrown to the caller, so it is reported instead of being shown as an absent
 * payment method, and it is never cached.
 */
export async function retrievePaymentMethodInfo(
  stripePaymentMethodId: string | null | undefined
): Promise<PaymentMethodInfo | null> {
  if (!stripePaymentMethodId) {
    return null;
  }

  const now = Date.now();
  const cached = paymentMethodInfoCache.get(stripePaymentMethodId);
  if (cached) {
    if (cached.expiresAt > now) {
      paymentMethodInfoCache.delete(stripePaymentMethodId);
      paymentMethodInfoCache.set(stripePaymentMethodId, cached);
      return clonePaymentMethodInfo(cached.info);
    }
    paymentMethodInfoCache.delete(stripePaymentMethodId);
  }

  let pending = inflightPaymentMethodInfo.get(stripePaymentMethodId);
  if (!pending) {
    const entry = fetchPaymentMethodInfo(stripePaymentMethodId);
    pending = entry;
    inflightPaymentMethodInfo.set(stripePaymentMethodId, entry);
    void entry.then(
      info => {
        if (inflightPaymentMethodInfo.get(stripePaymentMethodId) !== entry) return;
        inflightPaymentMethodInfo.delete(stripePaymentMethodId);
        writeCachedPaymentMethodInfo(stripePaymentMethodId, info);
      },
      () => {
        if (inflightPaymentMethodInfo.get(stripePaymentMethodId) === entry) {
          inflightPaymentMethodInfo.delete(stripePaymentMethodId);
        }
      }
    );
  }

  return clonePaymentMethodInfo(await pending);
}
