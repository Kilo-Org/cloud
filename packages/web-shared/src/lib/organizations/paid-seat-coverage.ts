import type Stripe from 'stripe';
import {
  isPaidSeatInvoiceLine,
  isSeatInvoiceLine,
} from '@kilocode/web-shared/lib/organizations/stripe-seat-line-items';
import { getNetPretaxLineAmountMinor } from '@kilocode/web-shared/lib/service-fees/calculation';

export const SEAT_SUBSCRIPTION_METADATA_TYPES: ReadonlySet<string> = new Set([
  'seats',
  'stripe-checkout-seats',
  'organization_seats',
]);

export type PaidSeatCoverageStatus = 'active' | 'revoked';

export type PaidSeatCoverageRevokedReason =
  | 'subscription_inactive'
  | 'invoice_not_paid'
  | 'invalid_period'
  | 'unattributed_payment_reduction'
  | 'dispute_open'
  | 'dispute_lost'
  | 'no_paid_seats'
  | 'zero_net_paid_amount';

export type PaidSeatCoverageCreditNoteLine = {
  amount: number;
  invoice_line_item?: string | null;
};

export type PaidSeatCoverageCreditNote = {
  id: string;
  status: string;
  amount: number;
  refunds?: Array<{ refund: string | { id: string } | null }> | null;
  lines: readonly PaidSeatCoverageCreditNoteLine[];
};

export type PaidSeatCoverageEvaluationInput = {
  invoice: Stripe.Invoice;
  invoiceLines: readonly Stripe.InvoiceLineItem[];
  subscription: Stripe.Subscription;
  refunds: readonly Stripe.Refund[];
  disputes: readonly Stripe.Dispute[];
  creditNotes: readonly PaidSeatCoverageCreditNote[];
};

export type PaidSeatCoverageEvaluation = {
  organizationId: string;
  subscriptionStripeId: string;
  invoiceStripeId: string;
  periodStart: string;
  periodEnd: string;
  paidSeatQuantity: number;
  netPaidAmountCents: number;
  subscriptionStatus: string;
  subscriptionEnded: boolean;
  status: PaidSeatCoverageStatus;
  revokedReason: PaidSeatCoverageRevokedReason | null;
};

const COUNTED_REFUND_STATUSES: ReadonlySet<string> = new Set(['succeeded', 'pending']);
const FAVORABLE_DISPUTE_STATUSES: ReadonlySet<string> = new Set([
  'won',
  'prevented',
  'warning_closed',
]);

export function getSeatSubscriptionOrganizationId(
  subscription: Pick<Stripe.Subscription, 'metadata'>
): string | null {
  const type = subscription.metadata?.type;
  const organizationId = subscription.metadata?.organizationId;
  if (!type || !SEAT_SUBSCRIPTION_METADATA_TYPES.has(type)) return null;
  if (!organizationId || organizationId.trim() === '') return null;
  return organizationId;
}

export function getInvoiceSubscriptionId(invoice: Pick<Stripe.Invoice, 'parent'>): string | null {
  const subscription = invoice.parent?.subscription_details?.subscription ?? null;
  if (!subscription) return null;
  return typeof subscription === 'string' ? subscription : subscription.id;
}

export function isSeatSubscriptionInvoice(invoice: Pick<Stripe.Invoice, 'parent'>): boolean {
  const subscription = invoice.parent?.subscription_details?.subscription;
  if (!subscription) return false;
  const type = invoice.parent?.subscription_details?.metadata?.type;
  return type != null && SEAT_SUBSCRIPTION_METADATA_TYPES.has(type);
}

function getSeatLineNetAmountMinor(line: Stripe.InvoiceLineItem, invoiceCurrency: string): number {
  const currency = invoiceCurrency || line.currency || 'usd';
  const normalizedLine =
    line.currency === currency ? line : ({ ...line, currency } as Stripe.InvoiceLineItem);
  const afterDiscounts = getNetPretaxLineAmountMinor(normalizedLine, currency);
  const creditBalanceReduction = (line.pretax_credit_amounts ?? [])
    .filter(entry => entry.type !== 'discount')
    .reduce((total, entry) => total + entry.amount, 0);
  return afterDiscounts - creditBalanceReduction;
}

function referenceId(reference: string | { id: string } | null | undefined): string | null {
  if (!reference) return null;
  return typeof reference === 'string' ? reference : reference.id;
}

function toIsoTimestamp(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

export function evaluatePaidSeatCoverage(
  input: PaidSeatCoverageEvaluationInput
): PaidSeatCoverageEvaluation | null {
  const { invoice, invoiceLines, subscription, refunds, disputes, creditNotes } = input;
  const organizationId = getSeatSubscriptionOrganizationId(subscription);
  if (!organizationId) return null;

  const invoiceSubscriptionId = getInvoiceSubscriptionId(invoice);
  if (invoiceSubscriptionId && invoiceSubscriptionId !== subscription.id) return null;
  if (!invoice.id) return null;

  const invoiceLineIds = new Set(invoiceLines.map(line => line.id));
  const seatLineIds = new Set<string>();
  const invoiceCurrency = invoice.currency || 'usd';
  let paidSeatQuantity = 0;
  let seatNetAmountCents = 0;
  let hasNonSeatLine = false;

  for (const line of invoiceLines) {
    if (isSeatInvoiceLine(line)) {
      seatLineIds.add(line.id);
      const lineNet = getSeatLineNetAmountMinor(line, invoiceCurrency);
      seatNetAmountCents += lineNet;
      if (lineNet > 0 || (lineNet === 0 && isPaidSeatInvoiceLine(line))) {
        paidSeatQuantity += line.quantity ?? 0;
      }
    } else if (line.amount !== 0) {
      hasNonSeatLine = true;
    }
  }

  let creditReductionCents = 0;
  let refundReductionCents = 0;
  let disputeReductionCents = 0;
  let unattributedReduction = false;
  let openDispute = false;
  let lostDispute = false;
  const refundIdsInCreditNotes = new Set<string>();

  for (const creditNote of creditNotes) {
    if (creditNote.status === 'void') continue;
    for (const refund of creditNote.refunds ?? []) {
      const refundId = referenceId(refund.refund);
      if (refundId) refundIdsInCreditNotes.add(refundId);
    }

    const lines = creditNote.lines ?? [];
    if (lines.length === 0) {
      if (creditNote.amount <= 0) continue;
      if (hasNonSeatLine) {
        unattributedReduction = true;
      } else {
        creditReductionCents += creditNote.amount;
      }
      continue;
    }

    for (const line of lines) {
      const amount = line.amount;
      if (amount <= 0) continue;
      const invoiceLineId = line.invoice_line_item ?? null;
      if (invoiceLineId && invoiceLineIds.has(invoiceLineId)) {
        if (seatLineIds.has(invoiceLineId)) {
          creditReductionCents += amount;
        }
        continue;
      }
      if (hasNonSeatLine) {
        unattributedReduction = true;
      } else {
        creditReductionCents += amount;
      }
    }
  }

  let standaloneRefundTotalCents = 0;
  for (const refund of refunds) {
    if (!COUNTED_REFUND_STATUSES.has(refund.status ?? '')) continue;
    if (refundIdsInCreditNotes.has(refund.id)) continue;
    standaloneRefundTotalCents += refund.amount;
  }
  if (standaloneRefundTotalCents > 0) {
    if (!hasNonSeatLine) {
      refundReductionCents += standaloneRefundTotalCents;
    } else if (
      (invoice.amount_paid ?? 0) > 0 &&
      standaloneRefundTotalCents >= (invoice.amount_paid ?? 0)
    ) {
      refundReductionCents += Math.max(0, seatNetAmountCents);
    } else {
      unattributedReduction = true;
    }
  }

  for (const dispute of disputes) {
    if (FAVORABLE_DISPUTE_STATUSES.has(dispute.status)) continue;
    if (dispute.status === 'lost') {
      lostDispute = true;
    } else {
      openDispute = true;
    }
    disputeReductionCents += dispute.amount ?? 0;
  }

  const netPaidAmountCents = Math.max(
    0,
    seatNetAmountCents - creditReductionCents - refundReductionCents - disputeReductionCents
  );

  const periodStartSeconds = Number.isFinite(invoice.period_start)
    ? invoice.period_start
    : invoice.created;
  const periodEndSeconds = Number.isFinite(invoice.period_end)
    ? invoice.period_end
    : periodStartSeconds;
  const periodValid = Number.isFinite(periodStartSeconds) && periodEndSeconds > periodStartSeconds;
  const periodStart = toIsoTimestamp(Number.isFinite(periodStartSeconds) ? periodStartSeconds : 0);
  const periodEnd = toIsoTimestamp(Number.isFinite(periodEndSeconds) ? periodEndSeconds : 0);

  const subscriptionEnded = subscription.ended_at != null;
  const subscriptionActive = subscription.status === 'active' && !subscriptionEnded;

  let status: PaidSeatCoverageStatus = 'active';
  let revokedReason: PaidSeatCoverageRevokedReason | null = null;
  const revoke = (reason: PaidSeatCoverageRevokedReason) => {
    if (status === 'active') {
      status = 'revoked';
      revokedReason = reason;
    }
  };

  if (!subscriptionActive) {
    revoke('subscription_inactive');
  } else if (invoice.status !== 'paid') {
    revoke('invoice_not_paid');
  } else if (!periodValid) {
    revoke('invalid_period');
  } else if (unattributedReduction) {
    revoke('unattributed_payment_reduction');
  } else if (lostDispute) {
    revoke('dispute_lost');
  } else if (openDispute) {
    revoke('dispute_open');
  } else if (paidSeatQuantity <= 0) {
    revoke('no_paid_seats');
  } else if (netPaidAmountCents <= 0) {
    revoke('zero_net_paid_amount');
  }

  return {
    organizationId,
    subscriptionStripeId: subscription.id,
    invoiceStripeId: invoice.id,
    periodStart,
    periodEnd,
    paidSeatQuantity,
    netPaidAmountCents,
    subscriptionStatus: subscription.status,
    subscriptionEnded,
    status,
    revokedReason,
  };
}
