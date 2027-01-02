import 'server-only';

import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { credit_transactions, type User } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { getUserFromAuth, type GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { captureMessage } from '@sentry/nextjs';
import { and, eq, inArray, isNull, type SQL } from 'drizzle-orm';
import Stripe from 'stripe';
import { consumeFixedWindowRateLimit } from '@/lib/fixed-window-rate-limit';
import { getAuthorizedOrgContext } from '@/lib/organizations/organization-auth';

const STRIPE_CHECKOUT_SESSION_ID_PATTERN = /^cs_[A-Za-z0-9_]{1,255}$/;

const DEFAULT_SESSION_CACHE_TTL_MS = 30_000;
const DEFAULT_SESSION_CACHE_MAX_ENTRIES = 500;

/** Stripe reads one account may cause in a minute, well above what one success page polls. */
const STRIPE_LOOKUP_LIMIT = 30;
const STRIPE_LOOKUP_WINDOW_SECONDS = 60;

/** The redirect-relevant fields of the ledger row, and nothing else. */
export type TopUpTransactionSummary = {
  id: string;
  organizationId: string | null;
  amountMicrodollars: number;
};

/**
 * `pending` means the checkout belongs to the caller but the ledger row is not
 * visible yet, which happens while the payment webhook is still settling.
 * `unavailable` covers every case where the caller may not resolve this checkout:
 * a malformed or unknown session id, no web session, or a session that belongs to
 * another account.
 */
export type TopUpTransactionLookup =
  | { status: 'found'; transaction: TopUpTransactionSummary }
  | { status: 'pending' }
  | { status: 'unavailable' };

/** Immutable checkout facts that are safe to reuse while the ledger row settles. */
type CachedSessionDetails = {
  organizationId: string | null;
  kiloUserId: string | null;
  paymentIds: string[];
};

/** A checkout Stripe says this caller can never resolve: unknown, or created by another account. */
const UNRESOLVABLE = 'unresolvable';

type CachedSession = CachedSessionDetails | typeof UNRESOLVABLE;

type CachedSessionEntry = { session: CachedSession; expiresAt: number };

const sessionCache = new Map<string, CachedSessionEntry>();

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
}

function cacheKey(userId: string, sessionId: string): string {
  return `${userId}:${sessionId}`;
}

function pruneExpiredEntries(now: number): void {
  for (const [key, entry] of sessionCache) {
    if (entry.expiresAt <= now) sessionCache.delete(key);
  }
}

function readCachedSession(key: string, now: number): CachedSession | null {
  pruneExpiredEntries(now);
  const entry = sessionCache.get(key);
  if (!entry) return null;
  // Re-insert so the most recently used entry is last in insertion order.
  sessionCache.delete(key);
  sessionCache.set(key, entry);
  return entry.session;
}

function writeCachedSession(key: string, session: CachedSession, now: number): void {
  pruneExpiredEntries(now);
  sessionCache.delete(key);
  const maxEntries = positiveIntegerEnv(
    'STRIPE_SESSION_CACHE_MAX_ENTRIES',
    DEFAULT_SESSION_CACHE_MAX_ENTRIES
  );
  while (sessionCache.size >= maxEntries) {
    const oldestKey = sessionCache.keys().next().value;
    if (oldestKey === undefined) break;
    sessionCache.delete(oldestKey);
  }
  const ttlMs = positiveIntegerEnv('STRIPE_SESSION_CACHE_TTL_MS', DEFAULT_SESSION_CACHE_TTL_MS);
  sessionCache.set(key, { session, expiresAt: now + ttlMs });
}

export function invalidateTopUpSessionCache(sessionId?: string): void {
  if (sessionId === undefined) {
    sessionCache.clear();
    return;
  }
  const suffix = `:${sessionId}`;
  for (const key of sessionCache.keys()) {
    if (key.endsWith(suffix)) sessionCache.delete(key);
  }
}

function paymentIdsForSession(session: Stripe.Checkout.Session): string[] {
  const paymentIntent =
    typeof session.payment_intent === 'string' || !session.payment_intent
      ? null
      : session.payment_intent;
  const paymentIntentId =
    typeof session.payment_intent === 'string'
      ? session.payment_intent
      : (paymentIntent?.id ?? null);

  // Historical rows key on the charge id rather than the payment intent id.
  const latestCharge = paymentIntent?.latest_charge ?? null;
  const latestChargeId =
    typeof latestCharge === 'string' ? latestCharge : (latestCharge?.id ?? null);

  return [paymentIntentId, latestChargeId].filter((id): id is string => Boolean(id));
}

function toSummary(transaction: {
  id: string;
  organization_id: string | null;
  amount_microdollars: number;
}): TopUpTransactionSummary {
  return {
    id: transaction.id,
    organizationId: transaction.organization_id,
    amountMicrodollars: transaction.amount_microdollars,
  };
}

/**
 * Whether the caller may read its own personal checkout. A credential signed for one organization
 * acts only there, so it never resolves a personal purchase of the same account.
 */
function ownsPersonalCheckout(
  auth: GetAuthResponse,
  user: User,
  checkoutUserId: string | null
): boolean {
  return auth.signedOrganizationId === undefined && checkoutUserId === user.id;
}

async function findLedgerTransaction(paymentIds: string[], ownerFilter: SQL | undefined) {
  return await db.query.credit_transactions.findFirst({
    columns: { id: true, organization_id: true, amount_microdollars: true },
    where: and(inArray(credit_transactions.stripe_payment_id, paymentIds), ownerFilter),
  });
}

async function resolveCachedSession(
  user: User,
  key: string,
  cached: CachedSessionDetails,
  auth: GetAuthResponse,
  requestMethod: 'GET' | 'POST'
): Promise<TopUpTransactionLookup> {
  let ownerFilter: SQL | undefined;
  if (cached.organizationId) {
    // Payments are on the support never-list: only a real (direct or inherited)
    // billing role may read an organization checkout. Re-check membership on
    // every call, even when the immutable Stripe session facts are cached.
    const organizationContext = await getAuthorizedOrgContext(
      cached.organizationId,
      ORGANIZATION_BILLING_ROLES,
      { requestMethod, membershipOnly: true, resolvedAuth: auth }
    );
    if (!organizationContext.success) {
      sessionCache.delete(key);
      return { status: 'unavailable' };
    }
    ownerFilter = eq(credit_transactions.organization_id, cached.organizationId);
  } else if (ownsPersonalCheckout(auth, user, cached.kiloUserId)) {
    ownerFilter = and(
      eq(credit_transactions.kilo_user_id, user.id),
      isNull(credit_transactions.organization_id)
    );
  } else {
    sessionCache.delete(key);
    return { status: 'unavailable' };
  }

  const transaction = await findLedgerTransaction(cached.paymentIds, ownerFilter);
  if (!transaction) {
    return { status: 'pending' };
  }
  sessionCache.delete(key);
  return { status: 'found', transaction: toSummary(transaction) };
}

export type FetchTopUpTransactionOptions = {
  resolvedAuth?: GetAuthResponse;
  requestMethod?: 'GET' | 'POST';
};

export async function fetchTopUpTransactionForStripeSession(
  sessionId: string,
  options: FetchTopUpTransactionOptions = {}
): Promise<TopUpTransactionLookup> {
  if (typeof sessionId !== 'string' || !STRIPE_CHECKOUT_SESSION_ID_PATTERN.test(sessionId)) {
    return { status: 'unavailable' };
  }

  const requestMethod = options.requestMethod ?? 'POST';
  const auth = options.resolvedAuth ?? (await getUserFromAuth({ adminOnly: false, requestMethod }));
  const { user } = auth;
  if (!user) {
    return { status: 'unavailable' };
  }

  const key = cacheKey(user.id, sessionId);
  const cached = readCachedSession(key, Date.now());
  if (cached === UNRESOLVABLE) {
    return { status: 'unavailable' };
  }
  if (cached) {
    return await resolveCachedSession(user, key, cached, auth, requestMethod);
  }

  // A limited caller keeps polling as if the payment were still settling. A limiter that cannot
  // answer does not hide a completed purchase from its buyer.
  const limit = await consumeFixedWindowRateLimit({
    name: 'topup-session-lookup',
    subject: user.id,
    limit: STRIPE_LOOKUP_LIMIT,
    windowSeconds: STRIPE_LOOKUP_WINDOW_SECONDS,
  });
  if (limit === 'limited') {
    return { status: 'pending' };
  }

  const client = await getStripeClient();
  let session: Stripe.Checkout.Session;
  try {
    session = await client.checkout.sessions.retrieve(sessionId, { expand: ['payment_intent'] });
  } catch (error) {
    logExceptInTest('Top-up checkout session could not be retrieved');
    captureMessage('Stripe checkout session lookup failed', {
      level: 'warning',
      tags: { source: 'payments/topup/success/actions' },
      extra: { errorName: error instanceof Error ? error.name : 'UnknownError' },
    });
    // Only an invalid request is about this checkout. A transport failure, a 429, a Stripe-side
    // 5xx or a refused server credential is not, so the page keeps retrying those.
    if (!(error instanceof Stripe.errors.StripeInvalidRequestError)) return { status: 'pending' };
    writeCachedSession(key, UNRESOLVABLE, Date.now());
    return { status: 'unavailable' };
  }

  if (session.payment_status !== 'paid') {
    captureMessage('Stripe session not found or not paid', {
      level: 'warning',
      tags: { source: 'payments/topup/success/actions' },
      extra: { paymentStatus: session.payment_status },
    });
  }

  // The checkout creator records the paying account in the session metadata:
  // `organizationId` for organization top-ups, otherwise `kiloUserId`.
  const sessionOrganizationId = session.metadata?.organizationId || null;
  const sessionKiloUserId = session.metadata?.kiloUserId || null;

  let ownerFilter: SQL | undefined;
  if (sessionOrganizationId) {
    // Payments are on the support never-list: only a real (direct or inherited)
    // billing role may read an organization checkout. Server actions are POSTs.
    const organizationContext = await getAuthorizedOrgContext(
      sessionOrganizationId,
      ORGANIZATION_BILLING_ROLES,
      { requestMethod, membershipOnly: true, resolvedAuth: auth }
    );
    if (!organizationContext.success) {
      sessionCache.delete(key);
      return { status: 'unavailable' };
    }
    ownerFilter = eq(credit_transactions.organization_id, sessionOrganizationId);
  } else if (ownsPersonalCheckout(auth, user, sessionKiloUserId)) {
    ownerFilter = and(
      eq(credit_transactions.kilo_user_id, user.id),
      isNull(credit_transactions.organization_id)
    );
  } else {
    // The paying account never changes, so another account's checkout stays unresolvable. The
    // buyer's own checkout is not cached as such: a personal credential can still resolve it.
    if (sessionKiloUserId !== user.id) writeCachedSession(key, UNRESOLVABLE, Date.now());
    return { status: 'unavailable' };
  }

  const paymentIds = paymentIdsForSession(session);
  if (paymentIds.length === 0) {
    return { status: 'pending' };
  }

  const transaction = await findLedgerTransaction(paymentIds, ownerFilter);
  if (!transaction) {
    logExceptInTest('Top-up checkout is settled but its ledger row is not visible yet');
    if (session.payment_status === 'paid') {
      writeCachedSession(
        key,
        { organizationId: sessionOrganizationId, kiloUserId: sessionKiloUserId, paymentIds },
        Date.now()
      );
    }
    return { status: 'pending' };
  }

  sessionCache.delete(key);
  return { status: 'found', transaction: toSummary(transaction) };
}
