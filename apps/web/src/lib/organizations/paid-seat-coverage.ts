import 'server-only';
import type Stripe from 'stripe';
import { and, desc, eq, inArray, lte, ne, sql } from 'drizzle-orm';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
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
 * All projection writers take the subscription lock before the invoice lock and
 * fetch authoritative Stripe state while holding them, so concurrent handlers
 * and the backfill cannot interleave their read and write.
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
  invoice: Stripe.Invoice
): Promise<Stripe.InvoiceLineItem[]> {
  const lines = [...(invoice.lines?.data ?? [])];
  let hasMore = invoice.lines?.has_more ?? invoice.lines == null;
  let startingAfter = lines.at(-1)?.id;
  while (hasMore) {
    if (!invoice.id) throw new Error('Cannot page invoice lines without an invoice id');
    const page = await stripe.invoices.listLineItems(invoice.id, {
      limit: PAGE_SIZE,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    lines.push(...page.data);
    hasMore = page.has_more;
    if (!hasMore) break;
    const cursor = page.data.at(-1)?.id;
    if (!cursor) throw new Error(`Invoice line page for invoice ${invoice.id} has no cursor`);
    startingAfter = cursor;
  }
  return lines;
}

async function listAllInvoicePayments(
  stripe: Stripe,
  invoice: Stripe.Invoice
): Promise<Stripe.InvoicePayment[]> {
  if (invoice.payments && invoice.payments.has_more === false) {
    return invoice.payments.data.filter(payment => payment.status === 'paid');
  }
  if (!invoice.id) throw new Error('Cannot list invoice payments without an invoice id');
  const payments: Stripe.InvoicePayment[] = [];
  let startingAfter: string | undefined;
  for (;;) {
    const page = await stripe.invoicePayments.list({
      invoice: invoice.id,
      status: 'paid',
      limit: PAGE_SIZE,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    payments.push(...page.data.filter(payment => payment.status === 'paid'));
    if (!page.has_more) break;
    const cursor = page.data.at(-1)?.id;
    if (!cursor) throw new Error(`Invoice payment page for invoice ${invoice.id} has no cursor`);
    startingAfter = cursor;
  }
  return payments;
}

async function resolveSettledInvoicePayments(
  stripe: Stripe,
  invoice: Stripe.Invoice
): Promise<{ chargeIds: string[]; complete: boolean }> {
  const amountPaid = Number.isFinite(invoice.amount_paid) ? invoice.amount_paid : 0;
  if (invoice.status !== 'paid' || amountPaid <= 0) {
    return { chargeIds: [], complete: true };
  }
  if (!invoice.id) return { chargeIds: [], complete: false };

  const payments = await listAllInvoicePayments(stripe, invoice);
  if (payments.length === 0) return { chargeIds: [], complete: false };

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
        const intent = await stripe.paymentIntents.retrieve(paymentIntentRef);
        latestCharge = intent.latest_charge;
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

async function listAllRefunds(stripe: Stripe, chargeId: string): Promise<Stripe.Refund[]> {
  const refunds: Stripe.Refund[] = [];
  let startingAfter: string | undefined;
  for (;;) {
    const page = await stripe.refunds.list({
      charge: chargeId,
      limit: PAGE_SIZE,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    refunds.push(...page.data);
    if (!page.has_more) break;
    const cursor = page.data.at(-1)?.id;
    if (!cursor) throw new Error(`Refund page for charge ${chargeId} has no cursor`);
    startingAfter = cursor;
  }
  return refunds;
}

async function listAllDisputes(stripe: Stripe, chargeId: string): Promise<Stripe.Dispute[]> {
  const disputes: Stripe.Dispute[] = [];
  let startingAfter: string | undefined;
  for (;;) {
    const page = await stripe.disputes.list({
      charge: chargeId,
      limit: PAGE_SIZE,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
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
  invoiceId: string
): Promise<PaidSeatCoverageCreditNote[]> {
  const creditNotes: PaidSeatCoverageCreditNote[] = [];
  let startingAfter: string | undefined;
  for (;;) {
    const page = await stripe.creditNotes.list({
      invoice: invoiceId,
      limit: PAGE_SIZE,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    for (const creditNote of page.data) {
      const lines = [...(creditNote.lines?.data ?? [])];
      let hasMore = creditNote.lines?.has_more ?? creditNote.lines == null;
      let lineCursor = lines.at(-1)?.id;
      while (hasMore) {
        const linePage = await stripe.creditNotes.listLineItems(creditNote.id, {
          limit: PAGE_SIZE,
          ...(lineCursor ? { starting_after: lineCursor } : {}),
        });
        lines.push(...linePage.data);
        hasMore = linePage.has_more;
        if (!hasMore) break;
        const nextCursor = linePage.data.at(-1)?.id;
        if (!nextCursor) {
          throw new Error(`Credit note ${creditNote.id} line page has no cursor`);
        }
        lineCursor = nextCursor;
      }
      creditNotes.push({
        id: creditNote.id,
        status: creditNote.status,
        amount: creditNote.amount,
        type: creditNote.type,
        pre_payment_amount: creditNote.pre_payment_amount,
        post_payment_amount: creditNote.post_payment_amount,
        refunds: creditNote.refunds,
        lines,
      });
    }
    if (!page.has_more) break;
    const cursor = page.data.at(-1)?.id;
    if (!cursor) throw new Error(`Credit note page for invoice ${invoiceId} has no cursor`);
    startingAfter = cursor;
  }
  return creditNotes;
}

async function getLatestSeatPurchase(
  tx: DrizzleTransaction,
  organizationId: string
): Promise<{ subscriptionStripeId: string; status: string } | null> {
  const [row] = await tx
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
}): Promise<Array<{ invoiceId: string }>> {
  const candidates: Array<{ invoiceId: string }> = [];
  let startingAfter: string | undefined;
  for (;;) {
    const page = await params.stripe.invoices.list({
      subscription: params.subscriptionStripeId,
      status: 'paid',
      limit: PAGE_SIZE,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    for (const invoice of page.data) {
      if (!invoice.id) continue;
      const lines = await listAllInvoiceLines(params.stripe, invoice);
      const period = getSeatServicePeriodSeconds(lines);
      if (period && period.start <= params.nowSeconds && params.nowSeconds < period.end) {
        candidates.push({ invoiceId: invoice.id });
      }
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

async function reconcileInvoiceLocked(
  tx: DrizzleTransaction,
  stripe: Stripe,
  params: {
    invoiceId: string;
    expectedSubscriptionId: string;
    eventVersion: number | null;
    now: Date;
  }
): Promise<OrganizationPaidSeatCoverage | null> {
  const invoice = await stripe.invoices.retrieve(params.invoiceId);
  const subscriptionStripeId = getInvoiceSubscriptionId(invoice);
  if (!subscriptionStripeId || subscriptionStripeId !== params.expectedSubscriptionId) {
    return null;
  }

  const subscription = await stripe.subscriptions.retrieve(subscriptionStripeId);
  if (!getSeatSubscriptionOrganizationId(subscription)) {
    return null;
  }

  const invoiceLines = await listAllInvoiceLines(stripe, invoice);
  const shouldResolvePaymentEvidence =
    invoice.status === 'paid' &&
    (invoice.amount_paid ?? 0) > 0 &&
    subscription.status === 'active' &&
    subscription.ended_at == null;

  let refunds: Stripe.Refund[] = [];
  let disputes: Stripe.Dispute[] = [];
  let creditNotes: PaidSeatCoverageCreditNote[] = [];
  const chargeRefunds: PaidSeatCoverageChargeRefundEvidence[] = [];
  let paymentEvidenceComplete = true;
  if (shouldResolvePaymentEvidence) {
    const settled = await resolveSettledInvoicePayments(stripe, invoice);
    paymentEvidenceComplete = settled.complete;
    const hasServiceFeeLine = invoiceLines.some(isServiceFeeInvoiceLine);
    for (const chargeId of settled.chargeIds) {
      const refundsForCharge = await listAllRefunds(stripe, chargeId);
      refunds = refunds.concat(refundsForCharge);
      if (hasServiceFeeLine && refundsForCharge.length > 0) {
        const charge = await stripe.charges.retrieve(chargeId);
        chargeRefunds.push({
          charge: {
            id: charge.id,
            amount: charge.amount,
            amount_refunded: charge.amount_refunded,
          },
          refunds: refundsForCharge,
        });
      }
      disputes = disputes.concat(await listAllDisputes(stripe, chargeId));
    }
    creditNotes = await listAllCreditNotes(stripe, invoice.id);
  }

  const evaluation = evaluatePaidSeatCoverage({
    invoice,
    invoiceLines,
    subscription,
    refunds,
    disputes,
    creditNotes,
    paymentEvidenceComplete,
    chargeRefunds,
  });
  if (!evaluation) return null;

  return persistEvaluationLocked(tx, evaluation, {
    eventVersion: params.eventVersion,
    now: params.now,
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
    return await db.transaction(async tx => {
      let subscriptionStripeId = params.subscriptionStripeId ?? null;
      if (!subscriptionStripeId) {
        const invoice = await stripe.invoices.retrieve(params.invoiceId);
        subscriptionStripeId = getInvoiceSubscriptionId(invoice);
        if (!subscriptionStripeId) return null;
      }
      await lockSubscription(tx, subscriptionStripeId);
      await lockInvoice(tx, params.invoiceId);
      return reconcileInvoiceLocked(tx, stripe, {
        invoiceId: params.invoiceId,
        expectedSubscriptionId: subscriptionStripeId,
        eventVersion: params.eventVersion,
        now,
      });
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
    return await db.transaction(async tx => {
      await lockSubscription(tx, params.subscriptionStripeId);
      const subscription = await stripe.subscriptions.retrieve(params.subscriptionStripeId);
      if (!getSeatSubscriptionOrganizationId(subscription)) return null;

      const eventVersion = params.eventVersion ?? Math.floor(now.getTime() / 1000);
      if (subscription.status !== 'active' || subscription.ended_at != null) {
        await revokeCoverageRowsForSubscription(
          tx,
          subscription.id,
          subscription.status,
          eventVersion
        );
        return null;
      }

      const latestInvoiceId = stripeReferenceId(subscription.latest_invoice);
      if (!latestInvoiceId) {
        await revokeCoverageRowsForSubscription(
          tx,
          subscription.id,
          subscription.status,
          eventVersion
        );
        return null;
      }

      await lockInvoice(tx, latestInvoiceId);
      return reconcileInvoiceLocked(tx, stripe, {
        invoiceId: latestInvoiceId,
        expectedSubscriptionId: subscription.id,
        eventVersion: params.eventVersion,
        now,
      });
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
    for (let attempt = 0; attempt < MAX_BACKFILL_LOCK_ATTEMPTS; attempt++) {
      const outcome = await db.transaction(async tx => {
        const initialPurchase = await getLatestSeatPurchase(tx, params.organizationId);
        const coverageSubscriptions = await tx
          .selectDistinct({
            subscriptionStripeId: organization_paid_seat_coverage.subscription_stripe_id,
          })
          .from(organization_paid_seat_coverage)
          .where(eq(organization_paid_seat_coverage.organization_id, params.organizationId));
        const lockedSubscriptionIds = new Set<string>(
          coverageSubscriptions.map(row => row.subscriptionStripeId)
        );
        if (initialPurchase) lockedSubscriptionIds.add(initialPurchase.subscriptionStripeId);
        for (const subscriptionStripeId of [...lockedSubscriptionIds].sort()) {
          await lockSubscription(tx, subscriptionStripeId);
        }

        const latestPurchase = await getLatestSeatPurchase(tx, params.organizationId);
        const activeSubscriptionId =
          latestPurchase?.status === 'active' ? latestPurchase.subscriptionStripeId : null;
        if (activeSubscriptionId && !lockedSubscriptionIds.has(activeSubscriptionId)) {
          // A newer active subscription appeared before the sorted locks were
          // taken. Retry in a new transaction so its lock is acquired in order.
          return { locked: false as const };
        }

        let currentInvoiceId: string | null = null;
        let row: OrganizationPaidSeatCoverage | null = null;
        let effectiveActiveSubscriptionId: string | null = null;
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
              nowSeconds: Math.floor(params.now.getTime() / 1000),
            });
            let bestPeriodEndMs = Number.NEGATIVE_INFINITY;
            for (const candidate of candidates) {
              await lockInvoice(tx, candidate.invoiceId);
              const reconciled = await reconcileInvoiceLocked(tx, params.stripe, {
                invoiceId: candidate.invoiceId,
                expectedSubscriptionId: activeSubscriptionId,
                eventVersion: null,
                now: params.now,
              });
              if (reconciled?.status === 'active') {
                const periodEndMs = Date.parse(reconciled.period_end);
                if (!row || periodEndMs > bestPeriodEndMs) {
                  currentInvoiceId = candidate.invoiceId;
                  row = reconciled;
                  bestPeriodEndMs = periodEndMs;
                }
              }
            }
          }
        }

        const lockedIds = [...lockedSubscriptionIds];
        if (lockedIds.length === 0) {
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
              inArray(organization_paid_seat_coverage.subscription_stripe_id, lockedIds)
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
