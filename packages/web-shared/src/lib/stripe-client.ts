import 'server-only';
import { readFileSync } from 'node:fs';
import Stripe from 'stripe';
import { captureMessage } from '@sentry/nextjs';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

/**
 * Whether local Stripe API calls should be skipped. Evaluated per call so runtime
 * toggles of `SKIP_STRIPE_API` take effect, including after module load in tests.
 * Production never skips Stripe calls.
 */
export function isStripeApiSkipped(): boolean {
  return process.env.NODE_ENV !== 'production' && process.env.SKIP_STRIPE_API === 'true';
}

// Stripe rejects requests that hit a locked object ("another API request or
// Stripe process is currently accessing it") and advises retrying; the SDK
// retries those with exponential backoff and jitter (0.5s doubling, 5s cap). The stripe@23
// default of 2 retries covers only ~1.5s and still let webhook contention fail,
// so 4 retries stretch the window to roughly 4-7.5s while staying bounded.
const STRIPE_MAX_NETWORK_RETRIES = 4;

/** Optional loopback Stripe-compatible boundary for local isolated environments. */
function localStripeBoundary(): Pick<Stripe.StripeConfig, 'host' | 'port' | 'protocol'> {
  const raw = process.env.STRIPE_API_BASE_URL;
  if (raw === undefined || raw === '') return {};
  const url = new URL(raw);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    url.protocol !== 'http:' ||
    !loopback ||
    url.username !== '' ||
    url.password !== '' ||
    (url.pathname !== '' && url.pathname !== '/')
  ) {
    throw new Error('STRIPE_API_BASE_URL must be a loopback http origin');
  }
  return { host: url.hostname, port: url.port === '' ? 80 : Number(url.port), protocol: 'http' };
}

/** One client per key value: a rotated key builds a new client on the next call. */
let cachedStripeClient: { secretKey: string; stripe: Stripe } | undefined;

function stripeClientFor(secretKey: string): Stripe {
  if (cachedStripeClient?.secretKey === secretKey) return cachedStripeClient.stripe;
  const stripe = new Stripe(secretKey, {
    apiVersion: '2026-09-30.endive',
    maxNetworkRetries: STRIPE_MAX_NETWORK_RETRIES,
    ...localStripeBoundary(),
  });
  if (fixtureInvoicesPath) answerInvoiceListsFromFixture(stripe);
  cachedStripeClient = { secretKey, stripe };
  return stripe;
}

/**
 * The Stripe client, with `STRIPE_SECRET_KEY` read for this call. Call it in the request that talks
 * to Stripe, never at module load. An unset key throws here, at first use, rather than when the
 * module loads; a failed read of the enrolled name rejects.
 */
export async function getStripeClient(): Promise<Stripe> {
  const secretKey = await readServerSecret('STRIPE_SECRET_KEY');
  if (!secretKey) {
    throw new Error('STRIPE_SECRET_KEY environment variable is not set');
  }
  return stripeClientFor(secretKey);
}

/**
 * A dev-only fixture client for reads a local E2E cannot reach any other way.
 *
 * `SKIP_STRIPE_API=true` already keeps every write local, but a billing-history
 * proof needs an invoice read, and no local stack can produce one. When the
 * fixture file is set (dev builds only, next to `SKIP_STRIPE_API`), the invoice
 * list the Kilo Pass billing history reads answers from the file instead of the
 * provider. The file's shape mirrors the Stripe SDK response, so the router runs
 * unchanged.
 */
const fixtureInvoicesPath =
  isStripeApiSkipped() && process.env.E2E_KILO_PASS_INVOICES_JSON
    ? process.env.E2E_KILO_PASS_INVOICES_JSON
    : null;

function fixtureInvoicesFor(subscription: string): Stripe.Invoice[] {
  if (!fixtureInvoicesPath) return [];
  const parsed = JSON.parse(readFileSync(fixtureInvoicesPath, 'utf8')) as {
    subscriptionId: string;
    invoices: Array<{
      id: string;
      created: number;
      amount_due: number;
      subtotal: number;
      billing_reason: string;
      currency: string;
      status: string;
      description: string;
      priceId: string | null;
    }>;
  };
  if (parsed.subscriptionId !== subscription) return [];
  return parsed.invoices.map(invoice => ({
    id: invoice.id,
    object: 'invoice',
    created: invoice.created,
    amount_due: invoice.amount_due,
    subtotal: invoice.subtotal,
    billing_reason: invoice.billing_reason,
    currency: invoice.currency,
    status: invoice.status,
    lines: {
      object: 'list',
      data: [
        {
          description: invoice.description,
          ...(invoice.priceId
            ? {
                pricing: {
                  price_details: {
                    price: invoice.priceId,
                  },
                },
              }
            : {}),
        },
      ],
      has_more: false,
      total_count: 1,
      url: `/v1/invoices/${invoice.id}/lines`,
    },
  })) as unknown as Stripe.Invoice[];
}

function answerInvoiceListsFromFixture(stripe: Stripe): void {
  // Stripe declares each resource's methods on its class prototype, so replacing
  // `stripe.invoices` wholesale would drop every other method and break the local
  // Stripe calls that use it. The cast is needed because the SDK types `list` on
  // the concrete resource class, and only this one read is replaced.
  stripe.invoices.list = (async (params: {
    subscription?: string;
    limit?: number;
    starting_after?: string;
  }) => {
    const all = fixtureInvoicesFor(params.subscription ?? '');
    // The billing history reads back to front and pages with a cursor, so the
    // fixture answers the same slice the provider would: after the named invoice,
    // then at most `limit` (one extra so the caller can see there is more).
    const afterIndex =
      params.starting_after === undefined
        ? -1
        : all.findIndex(invoice => invoice.id === params.starting_after);
    const start = afterIndex < 0 ? 0 : afterIndex + 1;
    const end = params.limit === undefined ? all.length : start + params.limit;
    const data = all.slice(start, end);
    return {
      object: 'list',
      data,
      has_more: end < all.length,
      total_count: all.length,
      url: '/v1/invoices',
    };
  }) as unknown as typeof stripe.invoices.list;
}

// The profile page asks whether a customer has a card on every render, and the
// answer only changes when a card is attached to or detached from that
// customer. Serve the last answer for a short window so a render does not wait
// on a Stripe round trip (which the client retries up to 4 times); callers clear
// it through `invalidateStripePaymentMethodCache` when the cards change.
const PAYMENT_METHOD_LOOKUP_TTL_MS = 60 * 1000;
const PAYMENT_METHOD_LOOKUP_MAX_ENTRIES = 2000;

type PaymentMethodLookup = { hasPaymentMethod: boolean; expiresAt: number };

const paymentMethodLookups = new Map<string, PaymentMethodLookup>();

/**
 * Drops the cached payment-method answer for a customer. Call it after a card
 * is attached to or detached from that customer, so the next read goes back to
 * Stripe. A webhook and a page render can run in different server instances, so
 * this only clears the instance that handles the change; the cache lifetime
 * bounds how long any other instance keeps the previous answer.
 */
export function invalidateStripePaymentMethodCache(stripeCustomerId: string): void {
  paymentMethodLookups.delete(stripeCustomerId);
}

function readCachedPaymentMethodLookup(stripeCustomerId: string): boolean | undefined {
  const lookup = paymentMethodLookups.get(stripeCustomerId);
  if (!lookup) return undefined;
  if (lookup.expiresAt <= Date.now()) {
    paymentMethodLookups.delete(stripeCustomerId);
    return undefined;
  }
  return lookup.hasPaymentMethod;
}

function writeCachedPaymentMethodLookup(stripeCustomerId: string, hasPaymentMethod: boolean) {
  if (!paymentMethodLookups.has(stripeCustomerId)) {
    // Map iteration follows insertion order, so the first key is the oldest
    // entry; one eviction keeps the map bounded on a long-lived instance.
    const oldest = paymentMethodLookups.keys().next();
    if (paymentMethodLookups.size >= PAYMENT_METHOD_LOOKUP_MAX_ENTRIES && !oldest.done) {
      paymentMethodLookups.delete(oldest.value);
    }
  }
  paymentMethodLookups.set(stripeCustomerId, {
    hasPaymentMethod,
    expiresAt: Date.now() + PAYMENT_METHOD_LOOKUP_TTL_MS,
  });
}

type ConstrainedMetadata = UserConstrainedMetadata | OrganizationConstrainedMetdata;

type OrganizationConstrainedMetdata = {
  metadata: {
    organizationId: string;
    /** The root organization of the family this organization pays through. */
    rootOrganizationId?: string;
  };
};

type UserConstrainedMetadata = {
  metadata: {
    kiloUserId: string;
  };
};

type CreateParams = Omit<Stripe.CustomerCreateParams, 'metadata'> & ConstrainedMetadata;

export async function createStripeCustomer(
  customer: CreateParams,
  options?: Stripe.RequestOptions
): Promise<Pick<Stripe.Customer, 'id'>> {
  if (isStripeApiSkipped()) {
    const metadataId =
      'kiloUserId' in customer.metadata
        ? customer.metadata.kiloUserId
        : customer.metadata.organizationId;
    return { id: `cus_local_${metadataId}` };
  }

  return (await getStripeClient()).customers.create(customer, options);
}

export async function deleteStripeCustomer(stripeCustomerId: string) {
  if (isStripeApiSkipped()) return;

  await (await getStripeClient()).customers.del(stripeCustomerId);
}

/**
 * Stripe answers `No such customer` (code `resource_missing`) when the id we
 * stored does not exist in the account the secret key belongs to — the customer
 * was deleted in Stripe, or the row points at another Stripe account (a local
 * database against a different key). Callers treat that as an absent customer
 * rather than a failure: a missing customer owns no payment methods and needs
 * no removal.
 */
export function isMissingStripeCustomerError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const { type, code, message } = error as {
    type?: unknown;
    code?: unknown;
    message?: unknown;
  };
  if (code === 'resource_missing') {
    return true;
  }
  return (
    type === 'StripeInvalidRequestError' &&
    typeof message === 'string' &&
    message.toLowerCase().includes('no such customer')
  );
}

export async function safeDeleteStripeCustomer(stripeCustomerId: string) {
  try {
    await deleteStripeCustomer(stripeCustomerId);
  } catch (error) {
    if (isMissingStripeCustomerError(error)) {
      const message = `Stripe customer ${stripeCustomerId} not found, continuing with GDPR removal`;
      console.log(message);
      captureMessage(message, {
        level: 'info',
        tags: { source: 'stripe-customer-removal' },
      });
      return;
    }
    throw error;
  }
}

export async function hasPaymentMethodInStripe({
  stripeCustomerId,
}: {
  stripeCustomerId: string;
}): Promise<boolean> {
  if (isStripeApiSkipped()) return false;

  const cached = readCachedPaymentMethodLookup(stripeCustomerId);
  if (cached !== undefined) return cached;

  // This function may become redundant if our in-db administration is accurate.
  const stripe = await getStripeClient();
  try {
    const paymentMethods = await stripe.paymentMethods.list({
      customer: stripeCustomerId,
      type: 'card',
    });
    const hasPaymentMethod = paymentMethods.data.length > 0;
    writeCachedPaymentMethodLookup(stripeCustomerId, hasPaymentMethod);
    return hasPaymentMethod;
  } catch (error) {
    if (!isMissingStripeCustomerError(error)) throw error;
    // The profile page reads this on every render. A stored id Stripe no
    // longer knows must degrade to "no payment method on file" — rethrowing
    // turned the whole profile into the error boundary's "Something went
    // wrong" page for that user.
    const message = `Stripe customer ${stripeCustomerId} not found, treating as no payment method`;
    console.log(message);
    captureMessage(message, {
      level: 'info',
      tags: { source: 'stripe-payment-method-lookup' },
    });
    writeCachedPaymentMethodLookup(stripeCustomerId, false);
    return false;
  }
}
