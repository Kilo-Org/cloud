import 'server-only';
import type Stripe from 'stripe';
import { and, eq, lte, ne, or, sql } from 'drizzle-orm';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  organization_paid_seat_coverage,
  organizations,
  type OrganizationPaidSeatCoverage,
} from '@kilocode/db/schema';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import {
  getStripeChargeInvoice,
  getStripeInvoiceChargeId,
} from '@kilocode/web-shared/lib/stripe-invoice-payments';
import {
  evaluatePaidSeatCoverage,
  getInvoiceSubscriptionId,
  getSeatSubscriptionOrganizationId,
  isSeatSubscriptionInvoice,
  type PaidSeatCoverageCreditNote,
  type PaidSeatCoverageEvaluation,
} from '@kilocode/web-shared/lib/organizations/paid-seat-coverage';
import { findOrganizationByStripeCustomerId } from '@kilocode/web-shared/lib/organizations/organizations';

const LOCK_SCOPE = 'organization_paid_seat_coverage';
const PAGE_SIZE = 100;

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
  let hasMore = invoice.lines?.has_more ?? false;
  let startingAfter = lines.at(-1)?.id;
  while (hasMore) {
    if (!invoice.id || !startingAfter) {
      throw new Error(`Cannot page invoice lines for invoice ${invoice.id}`);
    }
    const page = await stripe.invoices.listLineItems(invoice.id, {
      limit: PAGE_SIZE,
      starting_after: startingAfter,
    });
    lines.push(...page.data);
    hasMore = page.has_more;
    startingAfter = page.data.at(-1)?.id ?? startingAfter;
  }
  return lines;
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
      let hasMore = creditNote.lines?.has_more ?? false;
      let lineCursor = lines.at(-1)?.id;
      while (hasMore) {
        if (!lineCursor) {
          throw new Error(`Credit note ${creditNote.id} line page has no cursor`);
        }
        const linePage = await stripe.creditNotes.listLineItems(creditNote.id, {
          limit: PAGE_SIZE,
          starting_after: lineCursor,
        });
        lines.push(...linePage.data);
        hasMore = linePage.has_more;
        lineCursor = linePage.data.at(-1)?.id ?? lineCursor;
      }
      creditNotes.push({
        id: creditNote.id,
        status: creditNote.status,
        amount: creditNote.amount,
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
          lte(organization_paid_seat_coverage.period_end, evaluation.periodStart)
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
  const chargeId = await getStripeInvoiceChargeId(stripe, invoice);
  const refunds = chargeId ? await listAllRefunds(stripe, chargeId) : [];
  const disputes = chargeId ? await listAllDisputes(stripe, chargeId) : [];
  const creditNotes = await listAllCreditNotes(stripe, invoice.id);

  const evaluation = evaluatePaidSeatCoverage({
    invoice,
    invoiceLines,
    subscription,
    refunds,
    disputes,
    creditNotes,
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
  const stripe = params.stripe ?? (await getStripeClient());
  const now = params.now ?? new Date();
  return db.transaction(async tx => {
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
}

export async function syncPaidSeatCoverageForSubscription(params: {
  subscriptionStripeId: string;
  eventVersion: number | null;
  stripe?: Stripe;
  now?: Date;
}): Promise<OrganizationPaidSeatCoverage | null> {
  const stripe = params.stripe ?? (await getStripeClient());
  const now = params.now ?? new Date();
  return db.transaction(async tx => {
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
}

export async function reconcilePaidSeatCoverageForBackfill(params: {
  organizationId: string;
  subscriptionStripeId: string;
  stripe: Stripe;
  now: Date;
}): Promise<{
  currentInvoiceId: string | null;
  row: OrganizationPaidSeatCoverage | null;
}> {
  return db.transaction(async tx => {
    await lockSubscription(tx, params.subscriptionStripeId);
    const subscription = await params.stripe.subscriptions.retrieve(params.subscriptionStripeId);
    if (
      getSeatSubscriptionOrganizationId(subscription) !== params.organizationId ||
      subscription.status !== 'active' ||
      subscription.ended_at != null
    ) {
      return { currentInvoiceId: null, row: null };
    }

    const paidInvoices = await params.stripe.invoices.list({
      subscription: params.subscriptionStripeId,
      status: 'paid',
      limit: PAGE_SIZE,
    });
    const nowSeconds = Math.floor(params.now.getTime() / 1000);
    const currentInvoice = paidInvoices.data.find(
      invoice => invoice.period_start <= nowSeconds && nowSeconds < invoice.period_end
    );
    if (!currentInvoice) {
      return { currentInvoiceId: null, row: null };
    }

    await lockInvoice(tx, currentInvoice.id);
    const row = await reconcileInvoiceLocked(tx, params.stripe, {
      invoiceId: currentInvoice.id,
      expectedSubscriptionId: params.subscriptionStripeId,
      eventVersion: null,
      now: params.now,
    });

    await tx
      .delete(organization_paid_seat_coverage)
      .where(
        and(
          eq(organization_paid_seat_coverage.organization_id, params.organizationId),
          or(
            ne(organization_paid_seat_coverage.subscription_stripe_id, params.subscriptionStripeId),
            and(
              ne(organization_paid_seat_coverage.invoice_stripe_id, currentInvoice.id),
              lte(organization_paid_seat_coverage.period_end, params.now.toISOString())
            )
          )
        )
      );

    return { currentInvoiceId: currentInvoice.id, row };
  });
}

export async function deletePaidSeatCoverageRowsForOrganization(
  organizationId: string
): Promise<number> {
  const deleted = await db
    .delete(organization_paid_seat_coverage)
    .where(eq(organization_paid_seat_coverage.organization_id, organizationId))
    .returning({ id: organization_paid_seat_coverage.id });
  return deleted.length;
}

export async function hasPaidSeatCoverageRowForInvoice(invoiceStripeId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: organization_paid_seat_coverage.id })
    .from(organization_paid_seat_coverage)
    .where(eq(organization_paid_seat_coverage.invoice_stripe_id, invoiceStripeId))
    .limit(1);
  return row != null;
}

export async function hasPaidSeatCoverageRowForOrganization(
  organizationId: string
): Promise<boolean> {
  const [row] = await db
    .select({ id: organization_paid_seat_coverage.id })
    .from(organization_paid_seat_coverage)
    .where(eq(organization_paid_seat_coverage.organization_id, organizationId))
    .limit(1);
  return row != null;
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
  const invoiceId = invoice.id;
  const subscriptionStripeId = isSeatSubscriptionInvoice(invoice)
    ? getInvoiceSubscriptionId(invoice)
    : null;
  if (!subscriptionStripeId && !(await hasPaidSeatCoverageRowForInvoice(invoiceId))) return;
  await syncPaidSeatCoverageForInvoice({
    invoiceId,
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
  if (!(await hasPaidSeatCoverageRowForInvoice(invoiceId))) return;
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
  const customerId = stripeReferenceId(charge.customer);
  if (!customerId) return;
  const organization = await findOrganizationByStripeCustomerId(customerId);
  if (!organization) return;
  if (!(await hasPaidSeatCoverageRowForOrganization(organization.id))) return;

  const stripe = params.stripe ?? (await getStripeClient());
  const invoice = await getStripeChargeInvoice(stripe, charge);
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
  const stripe = params.stripe ?? (await getStripeClient());
  const charge = await stripe.charges.retrieve(chargeId);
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
