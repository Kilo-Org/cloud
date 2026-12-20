import 'server-only';
import pLimit from 'p-limit';
import type Stripe from 'stripe';
import { and, desc, eq, inArray, lte, ne, sql } from 'drizzle-orm';
import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import {
  organization_paid_seat_coverage,
  organization_seats_purchases,
  organizations,
  type OrganizationPaidSeatCoverage,
} from '@kilocode/db/schema';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { getStripeChargeInvoice } from '@kilocode/web-shared/lib/stripe-invoice-payments';
import {
  evaluatePaidSeatCoverage,
  getInvoiceSubscriptionId,
  getSeatServicePeriodSeconds,
  getSeatSubscriptionOrganizationId,
  isSeatSubscriptionInvoice,
  type PaidSeatCoverageChargeRefundEvidence,
  type PaidSeatCoverageCreditNote,
  type PaidSeatCoverageEvaluation,
} from '@kilocode/web-shared/lib/organizations/paid-seat-coverage';
import { isServiceFeeInvoiceLine } from '@kilocode/web-shared/lib/service-fees/metadata';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

const LOCK_SCOPE = 'organization_paid_seat_coverage';
const PAGE_SIZE = 100;
const STRIPE_READ_CONCURRENCY = 5;

type StripeReadLimiter = ReturnType<typeof pLimit>;

export const PAID_SEAT_COVERAGE_FAILURE_EVENT = 'paid_seat_coverage.reconciliation_failure';

export type PaidSeatCoverageFailureOperation = 'invoice' | 'subscription' | 'backfill' | 'dispute';

export function paidSeatCoverageFailureLog(input: {
  operation: PaidSeatCoverageFailureOperation;
  objectId: string;
  error: unknown;
}): {
  event: string;
  operation: PaidSeatCoverageFailureOperation;
  objectId: string;
  errorName: string;
} {
  return {
    event: PAID_SEAT_COVERAGE_FAILURE_EVENT,
    operation: input.operation,
    objectId: input.objectId,
    errorName: input.error instanceof Error ? input.error.name : typeof input.error,
  };
}

function logPaidSeatCoverageFailure(input: {
  operation: PaidSeatCoverageFailureOperation;
  objectId: string;
  error: unknown;
}): void {
  logExceptInTest(
    `[paid-seat-coverage] ${PAID_SEAT_COVERAGE_FAILURE_EVENT}`,
    paidSeatCoverageFailureLog(input)
  );
}

function stripeReferenceId(
  reference: string | { id: string } | null | undefined
): string | undefined {
  if (typeof reference === 'string') return reference || undefined;
  return reference?.id || undefined;
}

/**
 * Projection writes take the subscription lock before the invoice lock inside a
 * short SQL-only transaction. External Stripe reads happen before those locks
 * are acquired, so concurrent handlers and the backfill cannot interleave a
 * read and write while holding database connections during network I/O.
 */
async function lockSubscription(
  tx: DrizzleTransaction,
  subscriptionStripeId: string
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${LOCK_SCOPE}:subscription:${subscriptionStripeId}`}, 0))`
  );
}

async function lockInvoice(tx: DrizzleTransaction, invoiceStripeId: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${LOCK_SCOPE}:invoice:${invoiceStripeId}`}, 0))`
  );
}

async function listAllInvoiceLines(
  stripe: Stripe,
  invoice: Stripe.Invoice,
  limit: StripeReadLimiter
): Promise<Stripe.InvoiceLineItem[]> {
  const lines = [...(invoice.lines?.data ?? [])];
  let hasMore = invoice.lines?.has_more ?? invoice.lines == null;
  let startingAfter = lines.at(-1)?.id;
  while (hasMore) {
    if (!invoice.id) throw new Error('Cannot page invoice lines without an invoice id');
    const invoiceId = invoice.id;
    const page = await limit(() =>
      stripe.invoices.listLineItems(invoiceId, {
        limit: PAGE_SIZE,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      })
    );
    lines.push(...page.data);
    hasMore = page.has_more;
    if (!hasMore) break;
    const cursor = page.data.at(-1)?.id;
    if (!cursor) throw new Error(`Invoice line page for invoice ${invoiceId} has no cursor`);
    startingAfter = cursor;
  }
  return lines;
}

async function listAllInvoicePayments(
  stripe: Stripe,
  invoice: Stripe.Invoice,
  limit: StripeReadLimiter
): Promise<Stripe.InvoicePayment[]> {
  if (invoice.payments && invoice.payments.has_more === false) {
    return invoice.payments.data.filter(payment => payment.status === 'paid');
  }
  if (!invoice.id) throw new Error('Cannot list invoice payments without an invoice id');
  const invoiceId = invoice.id;
  const payments: Stripe.InvoicePayment[] = [];
  let startingAfter: string | undefined;
  for (;;) {
    const page = await limit(() =>
      stripe.invoicePayments.list({
        invoice: invoiceId,
        status: 'paid',
        limit: PAGE_SIZE,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      })
    );
    payments.push(...page.data.filter(payment => payment.status === 'paid'));
    if (!page.has_more) break;
    const cursor = page.data.at(-1)?.id;
    if (!cursor) throw new Error(`Invoice payment page for invoice ${invoiceId} has no cursor`);
    startingAfter = cursor;
  }
  return payments;
}

async function resolveSettledInvoicePayments(
  stripe: Stripe,
  invoice: Stripe.Invoice,
  limit: StripeReadLimiter
): Promise<{ chargeIds: string[]; complete: boolean }> {
  const amountPaid = Number.isFinite(invoice.amount_paid) ? invoice.amount_paid : 0;
  if (invoice.status !== 'paid' || amountPaid <= 0) {
    return { chargeIds: [], complete: true };
  }
  if (!invoice.id) return { chargeIds: [], complete: false };

  const payments = await listAllInvoicePayments(stripe, invoice, limit);
  if (payments.length === 0) return { chargeIds: [], complete: false };

  const paymentIntentIds = new Set<string>();
  for (const payment of payments) {
    const details = payment.payment;
    if (
      details?.type === 'payment_intent' &&
      typeof details.payment_intent === 'string' &&
      details.payment_intent
    ) {
      paymentIntentIds.add(details.payment_intent);
    }
  }
  const paymentIntents = new Map(
    await Promise.all(
      [...paymentIntentIds].map(async paymentIntentId => {
        const intent = await limit(() => stripe.paymentIntents.retrieve(paymentIntentId));
        return [paymentIntentId, intent] as const;
      })
    )
  );

  const chargeIds = new Set<string>();
  let complete = true;
  for (const payment of payments) {
    const details = payment.payment;
    if (!details) {
      complete = false;
      continue;
    }
    if (details.type === 'charge') {
      const chargeId = stripeReferenceId(details.charge);
      if (chargeId) chargeIds.add(chargeId);
      else complete = false;
      continue;
    }
    if (details.type === 'payment_intent') {
      const paymentIntentRef = details.payment_intent;
      let latestCharge: string | { id: string } | null | undefined = null;
      if (typeof paymentIntentRef === 'string') {
        if (!paymentIntentRef) {
          complete = false;
          continue;
        }
        const intent = paymentIntents.get(paymentIntentRef);
        latestCharge = intent?.latest_charge;
      } else if (paymentIntentRef && typeof paymentIntentRef === 'object') {
        latestCharge = (paymentIntentRef as Stripe.PaymentIntent).latest_charge;
      } else {
        complete = false;
        continue;
      }
      const chargeId = stripeReferenceId(latestCharge);
      if (chargeId) chargeIds.add(chargeId);
      else complete = false;
      continue;
    }
    complete = false;
  }

  if (chargeIds.size === 0) complete = false;
  return { chargeIds: [...chargeIds], complete };
}

async function listAllRefunds(
  stripe: Stripe,
  chargeId: string,
  limit: StripeReadLimiter
): Promise<Stripe.Refund[]> {
  const refunds: Stripe.Refund[] = [];
  let startingAfter: string | undefined;
  for (;;) {
    const page = await limit(() =>
      stripe.refunds.list({
        charge: chargeId,
        limit: PAGE_SIZE,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      })
    );
    refunds.push(...page.data);
    if (!page.has_more) break;
    const cursor = page.data.at(-1)?.id;
    if (!cursor) throw new Error(`Refund page for charge ${chargeId} has no cursor`);
    startingAfter = cursor;
  }
  return refunds;
}

async function listAllDisputes(
  stripe: Stripe,
  chargeId: string,
  limit: StripeReadLimiter
): Promise<Stripe.Dispute[]> {
  const disputes: Stripe.Dispute[] = [];
  let startingAfter: string | undefined;
  for (;;) {
    const page = await limit(() =>
      stripe.disputes.list({
        charge: chargeId,
        limit: PAGE_SIZE,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      })
    );
    disputes.push(...page.data);
    if (!page.has_more) break;
    const cursor = page.data.at(-1)?.id;
    if (!cursor) throw new Error(`Dispute page for charge ${chargeId} has no cursor`);
    startingAfter = cursor;
  }
  return disputes;
}

async function listAllCreditNotes(
  stripe: Stripe,
  invoiceId: string,
  limit: StripeReadLimiter
): Promise<PaidSeatCoverageCreditNote[]> {
  const rawCreditNotes: Stripe.CreditNote[] = [];
  let startingAfter: string | undefined;
  for (;;) {
    const page = await limit(() =>
      stripe.creditNotes.list({
        invoice: invoiceId,
        limit: PAGE_SIZE,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      })
    );
    rawCreditNotes.push(...page.data);
    if (!page.has_more) break;
    const cursor = page.data.at(-1)?.id;
    if (!cursor) throw new Error(`Credit note page for invoice ${invoiceId} has no cursor`);
    startingAfter = cursor;
  }

  return Promise.all(
    rawCreditNotes.map(async creditNote => {
      const lines = [...(creditNote.lines?.data ?? [])];
      let hasMore = creditNote.lines?.has_more ?? creditNote.lines == null;
      let lineCursor = lines.at(-1)?.id;
      while (hasMore) {
        const creditNoteId = creditNote.id;
        const linePage = await limit(() =>
          stripe.creditNotes.listLineItems(creditNoteId, {
            limit: PAGE_SIZE,
            ...(lineCursor ? { starting_after: lineCursor } : {}),
          })
        );
        lines.push(...linePage.data);
        hasMore = linePage.has_more;
        if (!hasMore) break;
        const nextCursor = linePage.data.at(-1)?.id;
        if (!nextCursor) {
          throw new Error(`Credit note ${creditNoteId} line page has no cursor`);
        }
        lineCursor = nextCursor;
      }
      return {
        id: creditNote.id,
        status: creditNote.status,
        amount: creditNote.amount,
        type: creditNote.type,
        pre_payment_amount: creditNote.pre_payment_amount,
        post_payment_amount: creditNote.post_payment_amount,
        refunds: creditNote.refunds,
        lines,
      };
    })
  );
}

async function getLatestSeatPurchase(
  connection: DrizzleConnection,
  organizationId: string
): Promise<{ subscriptionStripeId: string; status: string } | null> {
  const [row] = await connection
    .select({
      subscriptionStripeId: organization_seats_purchases.subscription_stripe_id,
      status: organization_seats_purchases.subscription_status,
    })
    .from(organization_seats_purchases)
    .where(eq(organization_seats_purchases.organization_id, organizationId))
    .orderBy(desc(organization_seats_purchases.created_at), desc(organization_seats_purchases.id))
    .limit(1);
  return row ?? null;
}

async function findCurrentPaidSeatInvoices(params: {
  stripe: Stripe;
  subscriptionStripeId: string;
  nowSeconds: number;
}): Promise<
  Array<{ invoiceId: string; invoice: Stripe.Invoice; invoiceLines: Stripe.InvoiceLineItem[] }>
> {
  const limit = pLimit(STRIPE_READ_CONCURRENCY);
  const candidates: Array<{
    invoiceId: string;
    invoice: Stripe.Invoice;
    invoiceLines: Stripe.InvoiceLineItem[];
  }> = [];
  let startingAfter: string | undefined;
  for (;;) {
    const page = await limit(() =>
      params.stripe.invoices.list({
        subscription: params.subscriptionStripeId,
        status: 'paid',
        limit: PAGE_SIZE,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      })
    );
    const pageCandidates = await Promise.all(
      page.data.map(async invoice => {
        if (!invoice.id) return null;
        const invoiceLines = await listAllInvoiceLines(params.stripe, invoice, limit);
        const period = getSeatServicePeriodSeconds(invoiceLines);
        if (period && period.start <= params.nowSeconds && params.nowSeconds < period.end) {
          return { invoiceId: invoice.id, invoice, invoiceLines };
        }
        return null;
      })
    );
    for (const candidate of pageCandidates) {
      if (candidate) candidates.push(candidate);
    }
    if (!page.has_more) break;
    const cursor = page.data.at(-1)?.id;
    if (!cursor) {
      throw new Error(
        `Paid invoice page for subscription ${params.subscriptionStripeId} has no cursor`
      );
    }
    startingAfter = cursor;
  }
  return candidates;
}

async function persistEvaluationLocked(
  tx: DrizzleTransaction,
  evaluation: PaidSeatCoverageEvaluation,
  options: { eventVersion: number | null; now: Date }
): Promise<OrganizationPaidSeatCoverage | null> {
  const [existing] = await tx
    .select()
    .from(organization_paid_seat_coverage)
    .where(eq(organization_paid_seat_coverage.invoice_stripe_id, evaluation.invoiceStripeId))
    .for('update')
    .limit(1);

  // Reject a stale or out-of-order event after a newer projection state.
  if (
    options.eventVersion != null &&
    existing &&
    existing.stripe_event_version > options.eventVersion
  ) {
    return existing;
  }

  const subscriptionActive =
    evaluation.subscriptionStatus === 'active' && !evaluation.subscriptionEnded;
  if (!subscriptionActive && !existing) {
    return null;
  }

  const [organization] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, evaluation.organizationId))
    .limit(1);
  if (!organization) return null;

  const storedVersion =
    options.eventVersion ??
    Math.max(existing?.stripe_event_version ?? 0, Math.floor(options.now.getTime() / 1000));

  const values = {
    organization_id: evaluation.organizationId,
    subscription_stripe_id: evaluation.subscriptionStripeId,
    invoice_stripe_id: evaluation.invoiceStripeId,
    period_start: evaluation.periodStart,
    period_end: evaluation.periodEnd,
    paid_seat_quantity: evaluation.paidSeatQuantity,
    net_paid_amount_cents: evaluation.netPaidAmountCents,
    subscription_status: evaluation.subscriptionStatus,
    status: evaluation.status,
    stripe_event_version: storedVersion,
  };

  const saved = existing
    ? await tx
        .update(organization_paid_seat_coverage)
        .set(values)
        .where(eq(organization_paid_seat_coverage.id, existing.id))
        .returning()
    : await tx.insert(organization_paid_seat_coverage).values(values).returning();
  const row = saved[0];
  if (!row) throw new Error('Failed to persist paid seat coverage projection');

  if (evaluation.status === 'active') {
    // Keep a superseded row while its period still covers now, so a renewal
    // paid before its replacement period starts does not drop coverage early.
    await tx
      .delete(organization_paid_seat_coverage)
      .where(
        and(
          eq(organization_paid_seat_coverage.organization_id, evaluation.organizationId),
          eq(
            organization_paid_seat_coverage.subscription_stripe_id,
            evaluation.subscriptionStripeId
          ),
          ne(organization_paid_seat_coverage.invoice_stripe_id, evaluation.invoiceStripeId),
          lte(organization_paid_seat_coverage.period_end, options.now.toISOString())
        )
      );
  }

  return row;
}

async function fetchInvoiceCoverageEvaluation(
  stripe: Stripe,
  params: {
    invoiceId: string;
    expectedSubscriptionId: string;
    invoice?: Stripe.Invoice;
    subscription?: Stripe.Subscription;
    invoiceLines?: Stripe.InvoiceLineItem[];
  }
): Promise<PaidSeatCoverageEvaluation | null> {
  const limit = pLimit(STRIPE_READ_CONCURRENCY);
  const [invoice, subscription] = await Promise.all([
    params.invoice
      ? Promise.resolve(params.invoice)
      : limit(() => stripe.invoices.retrieve(params.invoiceId)),
    params.subscription
      ? Promise.resolve(params.subscription)
      : limit(() => stripe.subscriptions.retrieve(params.expectedSubscriptionId)),
  ]);
  const subscriptionStripeId = getInvoiceSubscriptionId(invoice);
  if (!subscriptionStripeId || subscriptionStripeId !== params.expectedSubscriptionId) {
    return null;
  }
  if (!getSeatSubscriptionOrganizationId(subscription)) {
    return null;
  }

  const shouldResolvePaymentEvidence =
    invoice.status === 'paid' &&
    (invoice.amount_paid ?? 0) > 0 &&
    subscription.status === 'active' &&
    subscription.ended_at == null;

  let invoiceLines: Stripe.InvoiceLineItem[];
  let refunds: Stripe.Refund[] = [];
  let disputes: Stripe.Dispute[] = [];
  let creditNotes: PaidSeatCoverageCreditNote[] = [];
  const chargeRefunds: PaidSeatCoverageChargeRefundEvidence[] = [];
  let paymentEvidenceComplete = true;
  if (shouldResolvePaymentEvidence) {
    const [resolvedInvoiceLines, settled, resolvedCreditNotes] = await Promise.all([
      params.invoiceLines
        ? Promise.resolve(params.invoiceLines)
        : listAllInvoiceLines(stripe, invoice, limit),
      resolveSettledInvoicePayments(stripe, invoice, limit),
      listAllCreditNotes(stripe, invoice.id, limit),
    ]);
    invoiceLines = resolvedInvoiceLines;
    paymentEvidenceComplete = settled.complete;
    creditNotes = resolvedCreditNotes;
    const hasServiceFeeLine = invoiceLines.some(isServiceFeeInvoiceLine);
    const chargeResults = await Promise.all(
      settled.chargeIds.map(async chargeId => {
        const [refundsForCharge, disputesForCharge] = await Promise.all([
          listAllRefunds(stripe, chargeId, limit),
          listAllDisputes(stripe, chargeId, limit),
        ]);
        let chargeRefund: PaidSeatCoverageChargeRefundEvidence | null = null;
        if (hasServiceFeeLine && refundsForCharge.length > 0) {
          const charge = await limit(() => stripe.charges.retrieve(chargeId));
          chargeRefund = {
            charge: {
              id: charge.id,
              amount: charge.amount,
              amount_refunded: charge.amount_refunded,
            },
            refunds: refundsForCharge,
          };
        }
        return { refundsForCharge, disputesForCharge, chargeRefund };
      })
    );
    for (const result of chargeResults) {
      refunds = refunds.concat(result.refundsForCharge);
      disputes = disputes.concat(result.disputesForCharge);
      if (result.chargeRefund) chargeRefunds.push(result.chargeRefund);
    }
  } else {
    invoiceLines = params.invoiceLines ?? (await listAllInvoiceLines(stripe, invoice, limit));
  }

  return evaluatePaidSeatCoverage({
    invoice,
    invoiceLines,
    subscription,
    refunds,
    disputes,
    creditNotes,
    paymentEvidenceComplete,
    chargeRefunds,
  });
}

async function persistEvaluation(
  evaluation: PaidSeatCoverageEvaluation,
  options: { eventVersion: number | null; now: Date }
): Promise<OrganizationPaidSeatCoverage | null> {
  return db.transaction(async tx => {
    await lockSubscription(tx, evaluation.subscriptionStripeId);
    await lockInvoice(tx, evaluation.invoiceStripeId);
    return persistEvaluationLocked(tx, evaluation, options);
  });
}

async function revokeCoverageRowsForSubscription(
  tx: DrizzleTransaction,
  subscriptionStripeId: string,
  subscriptionStatus: string,
  eventVersion: number
): Promise<void> {
  await tx
    .update(organization_paid_seat_coverage)
    .set({
      status: 'revoked',
      subscription_status: subscriptionStatus,
      stripe_event_version: eventVersion,
    })
    .where(
      and(
        eq(organization_paid_seat_coverage.subscription_stripe_id, subscriptionStripeId),
        lte(organization_paid_seat_coverage.stripe_event_version, eventVersion)
      )
    );
}

async function revokeSubscriptionCoverage(
  subscriptionStripeId: string,
  subscriptionStatus: string,
  eventVersion: number
): Promise<void> {
  await db.transaction(async tx => {
    await lockSubscription(tx, subscriptionStripeId);
    await revokeCoverageRowsForSubscription(
      tx,
      subscriptionStripeId,
      subscriptionStatus,
      eventVersion
    );
  });
}

export async function syncPaidSeatCoverageForInvoice(params: {
  invoiceId: string;
  subscriptionStripeId?: string | null;
  eventVersion: number | null;
  stripe?: Stripe;
  now?: Date;
}): Promise<OrganizationPaidSeatCoverage | null> {
  try {
    const stripe = params.stripe ?? (await getStripeClient());
    const now = params.now ?? new Date();
    let subscriptionStripeId = params.subscriptionStripeId ?? null;
    let prefetchedInvoice: Stripe.Invoice | undefined;
    if (!subscriptionStripeId) {
      prefetchedInvoice = await stripe.invoices.retrieve(params.invoiceId);
      subscriptionStripeId = getInvoiceSubscriptionId(prefetchedInvoice);
      if (!subscriptionStripeId) return null;
    }
    const evaluation = await fetchInvoiceCoverageEvaluation(stripe, {
      invoiceId: params.invoiceId,
      expectedSubscriptionId: subscriptionStripeId,
      invoice: prefetchedInvoice,
    });
    if (!evaluation) return null;
    return await persistEvaluation(evaluation, {
      eventVersion: params.eventVersion,
      now,
    });
  } catch (error) {
    logPaidSeatCoverageFailure({
      operation: 'invoice',
      objectId: params.invoiceId,
      error,
    });
    throw error;
  }
}

export async function syncPaidSeatCoverageForSubscription(params: {
  subscriptionStripeId: string;
  eventVersion: number | null;
  stripe?: Stripe;
  now?: Date;
}): Promise<OrganizationPaidSeatCoverage | null> {
  try {
    const stripe = params.stripe ?? (await getStripeClient());
    const now = params.now ?? new Date();
    const subscription = await stripe.subscriptions.retrieve(params.subscriptionStripeId);
    if (!getSeatSubscriptionOrganizationId(subscription)) return null;

    const eventVersion = params.eventVersion ?? Math.floor(now.getTime() / 1000);
    if (subscription.status !== 'active' || subscription.ended_at != null) {
      await revokeSubscriptionCoverage(subscription.id, subscription.status, eventVersion);
      return null;
    }

    const latestInvoiceId = stripeReferenceId(subscription.latest_invoice);
    if (!latestInvoiceId) {
      await revokeSubscriptionCoverage(subscription.id, subscription.status, eventVersion);
      return null;
    }

    const evaluation = await fetchInvoiceCoverageEvaluation(stripe, {
      invoiceId: latestInvoiceId,
      expectedSubscriptionId: subscription.id,
      subscription,
    });
    if (!evaluation) return null;
    return await persistEvaluation(evaluation, {
      eventVersion: params.eventVersion,
      now,
    });
  } catch (error) {
    logPaidSeatCoverageFailure({
      operation: 'subscription',
      objectId: params.subscriptionStripeId,
      error,
    });
    throw error;
  }
}

function isStaleBackfillCoverageRow(
  row: OrganizationPaidSeatCoverage,
  context: {
    currentActiveSubscriptionId: string | null;
    currentInvoiceId: string | null;
    nowMs: number;
  }
): boolean {
  if (!context.currentActiveSubscriptionId) return true;
  if (row.subscription_stripe_id !== context.currentActiveSubscriptionId) return true;
  if (context.currentInvoiceId && row.invoice_stripe_id === context.currentInvoiceId) {
    return false;
  }
  const periodStartMs = Date.parse(row.period_start);
  const periodEndMs = Date.parse(row.period_end);
  if (Number.isFinite(periodEndMs) && periodEndMs <= context.nowMs) return true;
  if (row.status === 'revoked') return context.currentInvoiceId != null;
  if (
    !context.currentInvoiceId &&
    Number.isFinite(periodStartMs) &&
    Number.isFinite(periodEndMs) &&
    periodStartMs <= context.nowMs &&
    context.nowMs < periodEndMs
  ) {
    return true;
  }
  return false;
}

type LatestSeatPurchaseSnapshot = { subscriptionStripeId: string; status: string };

function seatPurchaseSnapshotKey(purchase: LatestSeatPurchaseSnapshot | null): string {
  return purchase ? JSON.stringify([purchase.subscriptionStripeId, purchase.status]) : '';
}

function coverageRowSnapshotKey(row: OrganizationPaidSeatCoverage): string {
  return JSON.stringify([
    row.id,
    row.subscription_stripe_id,
    row.invoice_stripe_id,
    row.period_start,
    row.period_end,
    row.paid_seat_quantity,
    row.net_paid_amount_cents,
    row.subscription_status,
    row.status,
    row.stripe_event_version,
  ]);
}

function coverageRowsSnapshotKey(rows: readonly OrganizationPaidSeatCoverage[]): string {
  return rows.map(coverageRowSnapshotKey).sort().join('\n');
}

const MAX_BACKFILL_LOCK_ATTEMPTS = 5;

export async function reconcilePaidSeatCoverageForBackfill(params: {
  organizationId: string;
  stripe: Stripe;
  now: Date;
}): Promise<{
  currentInvoiceId: string | null;
  row: OrganizationPaidSeatCoverage | null;
  removedRows: number;
}> {
  try {
    const nowMs = params.now.getTime();
    const nowSeconds = Math.floor(nowMs / 1000);
    for (let attempt = 0; attempt < MAX_BACKFILL_LOCK_ATTEMPTS; attempt++) {
      // Snapshot the database state before any Stripe reads. The final write
      // transaction verifies these snapshots under the subscription locks so a
      // concurrent renewal or subscription change forces a retry instead of
      // being overwritten or pruned from a stale view.
      const [snapshotPurchase, snapshotRows] = await Promise.all([
        getLatestSeatPurchase(db, params.organizationId),
        db
          .select()
          .from(organization_paid_seat_coverage)
          .where(eq(organization_paid_seat_coverage.organization_id, params.organizationId)),
      ]);
      const purchaseSnapshotKey = seatPurchaseSnapshotKey(snapshotPurchase);
      const rowsSnapshotKey = coverageRowsSnapshotKey(snapshotRows);

      const activeSubscriptionId =
        snapshotPurchase?.status === 'active' ? snapshotPurchase.subscriptionStripeId : null;
      let effectiveActiveSubscriptionId: string | null = null;
      const evaluations: PaidSeatCoverageEvaluation[] = [];
      if (activeSubscriptionId) {
        const subscription = await params.stripe.subscriptions.retrieve(activeSubscriptionId);
        if (
          getSeatSubscriptionOrganizationId(subscription) === params.organizationId &&
          subscription.status === 'active' &&
          subscription.ended_at == null
        ) {
          effectiveActiveSubscriptionId = activeSubscriptionId;
          const candidates = await findCurrentPaidSeatInvoices({
            stripe: params.stripe,
            subscriptionStripeId: activeSubscriptionId,
            nowSeconds,
          });
          for (const candidate of candidates) {
            const evaluation = await fetchInvoiceCoverageEvaluation(params.stripe, {
              invoiceId: candidate.invoiceId,
              expectedSubscriptionId: activeSubscriptionId,
              invoice: candidate.invoice,
              subscription,
              invoiceLines: candidate.invoiceLines,
            });
            if (evaluation) evaluations.push(evaluation);
          }
        }
      }

      const subscriptionIdSet = new Set<string>();
      for (const row of snapshotRows) subscriptionIdSet.add(row.subscription_stripe_id);
      if (snapshotPurchase) subscriptionIdSet.add(snapshotPurchase.subscriptionStripeId);
      for (const evaluation of evaluations) {
        subscriptionIdSet.add(evaluation.subscriptionStripeId);
      }
      const lockedSubscriptionIds = [...subscriptionIdSet].sort();
      const lockedInvoiceIds = [
        ...new Set(evaluations.map(evaluation => evaluation.invoiceStripeId)),
      ].sort();

      const outcome = await db.transaction(async tx => {
        for (const subscriptionStripeId of lockedSubscriptionIds) {
          await lockSubscription(tx, subscriptionStripeId);
        }

        const latestPurchase = await getLatestSeatPurchase(tx, params.organizationId);
        if (seatPurchaseSnapshotKey(latestPurchase) !== purchaseSnapshotKey) {
          return { locked: false as const };
        }

        const currentRows = await tx
          .select()
          .from(organization_paid_seat_coverage)
          .where(eq(organization_paid_seat_coverage.organization_id, params.organizationId))
          .for('update');
        if (coverageRowsSnapshotKey(currentRows) !== rowsSnapshotKey) {
          return { locked: false as const };
        }

        for (const invoiceStripeId of lockedInvoiceIds) {
          await lockInvoice(tx, invoiceStripeId);
        }

        let currentInvoiceId: string | null = null;
        let row: OrganizationPaidSeatCoverage | null = null;
        let bestPeriodEndMs = Number.NEGATIVE_INFINITY;
        for (const evaluation of evaluations) {
          const reconciled = await persistEvaluationLocked(tx, evaluation, {
            eventVersion: null,
            now: params.now,
          });
          if (reconciled?.status === 'active') {
            const periodEndMs = Date.parse(reconciled.period_end);
            if (!row || periodEndMs > bestPeriodEndMs) {
              currentInvoiceId = evaluation.invoiceStripeId;
              row = reconciled;
              bestPeriodEndMs = periodEndMs;
            }
          }
        }

        if (lockedSubscriptionIds.length === 0) {
          return {
            locked: true as const,
            result: { currentInvoiceId, row, removedRows: 0 },
          };
        }

        const rows = await tx
          .select()
          .from(organization_paid_seat_coverage)
          .where(
            and(
              eq(organization_paid_seat_coverage.organization_id, params.organizationId),
              inArray(organization_paid_seat_coverage.subscription_stripe_id, lockedSubscriptionIds)
            )
          )
          .for('update');
        const staleIds = rows
          .filter(candidate =>
            isStaleBackfillCoverageRow(candidate, {
              currentActiveSubscriptionId: effectiveActiveSubscriptionId,
              currentInvoiceId,
              nowMs,
            })
          )
          .map(candidate => candidate.id);
        if (staleIds.length > 0) {
          await tx
            .delete(organization_paid_seat_coverage)
            .where(inArray(organization_paid_seat_coverage.id, staleIds));
        }

        return {
          locked: true as const,
          result: { currentInvoiceId, row, removedRows: staleIds.length },
        };
      });
      if (outcome.locked) return outcome.result;
    }
    throw new Error(
      `Paid seat coverage backfill could not lock the current subscription for organization ${params.organizationId}`
    );
  } catch (error) {
    logPaidSeatCoverageFailure({
      operation: 'backfill',
      objectId: params.organizationId,
      error,
    });
    throw error;
  }
}

export async function handlePaidSeatCoverageInvoiceEvent(params: {
  invoice: Stripe.Invoice;
  eventCreated: number;
  stripe?: Stripe;
}): Promise<void> {
  if (!isSeatSubscriptionInvoice(params.invoice)) return;
  const subscriptionStripeId = getInvoiceSubscriptionId(params.invoice);
  if (!subscriptionStripeId || !params.invoice.id) return;
  await syncPaidSeatCoverageForInvoice({
    invoiceId: params.invoice.id,
    subscriptionStripeId,
    eventVersion: params.eventCreated,
    stripe: params.stripe,
  });
}

export async function handlePaidSeatCoverageChargeRefundEvent(params: {
  invoice: Stripe.Invoice | null;
  eventCreated: number;
  stripe?: Stripe;
}): Promise<void> {
  const invoice = params.invoice;
  if (!invoice?.id) return;
  const subscriptionStripeId = isSeatSubscriptionInvoice(invoice)
    ? getInvoiceSubscriptionId(invoice)
    : null;
  await syncPaidSeatCoverageForInvoice({
    invoiceId: invoice.id,
    subscriptionStripeId: subscriptionStripeId ?? undefined,
    eventVersion: params.eventCreated,
    stripe: params.stripe,
  });
}

export async function handlePaidSeatCoverageCreditNoteEvent(params: {
  creditNote: Pick<Stripe.CreditNote, 'invoice'>;
  eventCreated: number;
  stripe?: Stripe;
}): Promise<void> {
  const invoiceId = stripeReferenceId(params.creditNote.invoice);
  if (!invoiceId) return;
  await syncPaidSeatCoverageForInvoice({
    invoiceId,
    eventVersion: params.eventCreated,
    stripe: params.stripe,
  });
}

export async function handlePaidSeatCoverageDisputeEvent(params: {
  charge: Pick<Stripe.Charge, 'id' | 'customer' | 'payment_intent'> | null;
  eventCreated: number;
  stripe?: Stripe;
}): Promise<void> {
  const { charge } = params;
  if (!charge) return;
  let stripe: Stripe;
  let invoice: Stripe.Invoice | null;
  try {
    stripe = params.stripe ?? (await getStripeClient());
    invoice = await getStripeChargeInvoice(stripe, charge);
  } catch (error) {
    logPaidSeatCoverageFailure({ operation: 'dispute', objectId: charge.id, error });
    throw error;
  }
  if (!invoice?.id) return;
  const subscriptionStripeId = isSeatSubscriptionInvoice(invoice)
    ? getInvoiceSubscriptionId(invoice)
    : null;
  await syncPaidSeatCoverageForInvoice({
    invoiceId: invoice.id,
    subscriptionStripeId: subscriptionStripeId ?? undefined,
    eventVersion: params.eventCreated,
    stripe,
  });
}

export async function handlePaidSeatCoverageDisputeByIdEvent(params: {
  dispute: Pick<Stripe.Dispute, 'charge'>;
  eventCreated: number;
  stripe?: Stripe;
}): Promise<void> {
  const chargeId = stripeReferenceId(params.dispute.charge);
  if (!chargeId) return;
  let stripe: Stripe;
  let charge: Stripe.Charge;
  try {
    stripe = params.stripe ?? (await getStripeClient());
    charge = await stripe.charges.retrieve(chargeId);
  } catch (error) {
    logPaidSeatCoverageFailure({ operation: 'dispute', objectId: chargeId, error });
    throw error;
  }
  await handlePaidSeatCoverageDisputeEvent({
    charge,
    eventCreated: params.eventCreated,
    stripe,
  });
}

export async function handlePaidSeatCoverageSubscriptionEvent(params: {
  subscription: Pick<Stripe.Subscription, 'id' | 'metadata'>;
  eventCreated: number;
  stripe?: Stripe;
}): Promise<void> {
  if (!getSeatSubscriptionOrganizationId(params.subscription)) return;
  await syncPaidSeatCoverageForSubscription({
    subscriptionStripeId: params.subscription.id,
    eventVersion: params.eventCreated,
    stripe: params.stripe,
  });
}
