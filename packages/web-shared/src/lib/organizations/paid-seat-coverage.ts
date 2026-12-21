import type Stripe from 'stripe';
import {
  isPaidSeatInvoiceLine,
  isSeatInvoiceLine,
} from '@kilocode/web-shared/lib/organizations/stripe-seat-line-items';
import { getNetPretaxLineAmountMinor } from '@kilocode/web-shared/lib/service-fees/calculation';
import { isServiceFeeInvoiceLine } from '@kilocode/web-shared/lib/service-fees/metadata';
import { getVerifiedServiceFeeOnlyRefundIds } from '@kilocode/web-shared/lib/service-fees/refund-allocation';
import { ORGANIZATION_KILO_PASS_METADATA_TYPE } from '@kilocode/web-shared/lib/kilo-pass-org/stripe-metadata';

export { ORGANIZATION_KILO_PASS_METADATA_TYPE };

export const SEAT_SUBSCRIPTION_METADATA_TYPES: ReadonlySet<string> = new Set([
  'seats',
  'stripe-checkout-seats',
  'organization_seats',
]);

/**
 * Buying the organization Kilo Pass add-on changes the existing seat
 * subscription's metadata type to `kilo-pass-org` without replacing the seat
 * subscription. Its paid seat lines still prove seat coverage.
 */

export type PaidSeatCoverageStatus = 'active' | 'revoked';

export type PaidSeatCoverageRevokedReason =
  | 'subscription_inactive'
  | 'invoice_not_paid'
  | 'invalid_period'
  | 'payment_evidence_incomplete'
  | 'unattributed_payment_reduction'
  | 'dispute_open'
  | 'dispute_lost'
  | 'dispute_funds_withdrawn'
  | 'no_settled_payment'
  | 'no_paid_seats'
  | 'zero_net_paid_amount';

export type PaidSeatCoverageCreditNoteLine = {
  amount: number;
  type?: string | null;
  discount_amount?: number | null;
  discount_amounts?: ReadonlyArray<{ amount: number }> | null;
  pretax_credit_amounts?: ReadonlyArray<{ amount: number; type: string }> | null;
  invoice_line_item?: string | null;
};

export type PaidSeatCoverageCreditNoteRefund = {
  refund: string | { id: string } | null;
  amount_refunded?: number | null;
};

export type PaidSeatCoverageCreditNote = {
  id: string;
  status: string;
  amount: number;
  type?: string | null;
  pre_payment_amount?: number | null;
  post_payment_amount?: number | null;
  refunds?: ReadonlyArray<PaidSeatCoverageCreditNoteRefund> | null;
  lines: readonly PaidSeatCoverageCreditNoteLine[];
};

export type PaidSeatCoverageChargeRefundEvidence = {
  charge: Pick<Stripe.Charge, 'id' | 'amount' | 'amount_refunded'>;
  refunds: readonly Stripe.Refund[];
};

export type PaidSeatCoverageEvaluationInput = {
  invoice: Stripe.Invoice;
  invoiceLines: readonly Stripe.InvoiceLineItem[];
  subscription: Stripe.Subscription;
  refunds: readonly Stripe.Refund[];
  disputes: readonly Stripe.Dispute[];
  creditNotes: readonly PaidSeatCoverageCreditNote[];
  paymentEvidenceComplete?: boolean;
  chargeRefunds?: readonly PaidSeatCoverageChargeRefundEvidence[];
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

export type PaidSeatCoverageServicePeriod = {
  start: number;
  end: number;
};

const COUNTED_REFUND_STATUSES: ReadonlySet<string> = new Set(['succeeded', 'pending']);
const FAVORABLE_DISPUTE_STATUSES: ReadonlySet<string> = new Set([
  'won',
  'prevented',
  'warning_closed',
]);

function isSeatSubscriptionMetadataType(type: string | undefined): type is string {
  return (
    type != null &&
    (SEAT_SUBSCRIPTION_METADATA_TYPES.has(type) || type === ORGANIZATION_KILO_PASS_METADATA_TYPE)
  );
}

export function getSeatSubscriptionOrganizationId(
  subscription: Pick<Stripe.Subscription, 'metadata'>
): string | null {
  const type = subscription.metadata?.type;
  const organizationId = subscription.metadata?.organizationId;
  if (!isSeatSubscriptionMetadataType(type)) return null;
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
  return isSeatSubscriptionMetadataType(invoice.parent?.subscription_details?.metadata?.type);
}

/**
 * Returns the service period of the recognized seat invoice lines. The invoice
 * header period only bounds where invoice items can attach and is not the paid
 * service period. Paid seat price lines are preferred over promotional seat
 * lines, which can carry a different period.
 */
export function getSeatServicePeriodSeconds(
  invoiceLines: readonly Stripe.InvoiceLineItem[]
): PaidSeatCoverageServicePeriod | null {
  const seatLines = invoiceLines.filter(isSeatInvoiceLine);
  if (seatLines.length === 0) return null;

  const netPositiveSeatLines = seatLines.filter(
    line => getSeatLineNetAmountMinor(line, line.currency || 'usd') > 0
  );
  if (netPositiveSeatLines.length === 0) return null;
  const paidSeatLines = netPositiveSeatLines.filter(isPaidSeatInvoiceLine);
  const periodLines = paidSeatLines.length > 0 ? paidSeatLines : netPositiveSeatLines;

  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const line of periodLines) {
    const period = line.period;
    if (!period || !Number.isFinite(period.start) || !Number.isFinite(period.end)) continue;
    if (period.end <= period.start) continue;
    start = Math.min(start, period.start);
    end = Math.max(end, period.end);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return { start, end };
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

function getNetCreditNoteLineAmount(line: PaidSeatCoverageCreditNoteLine): number {
  const amount = Number.isFinite(line.amount) ? Math.max(0, line.amount) : 0;
  const explicitDiscount =
    typeof line.discount_amount === 'number' && Number.isFinite(line.discount_amount)
      ? Math.max(0, line.discount_amount)
      : 0;
  const discountAmountsTotal = (line.discount_amounts ?? []).reduce(
    (total, entry) => total + (Number.isFinite(entry.amount) ? Math.max(0, entry.amount) : 0),
    0
  );
  const pretaxDiscountsTotal = (line.pretax_credit_amounts ?? [])
    .filter(entry => entry.type === 'discount')
    .reduce(
      (total, entry) => total + (Number.isFinite(entry.amount) ? Math.max(0, entry.amount) : 0),
      0
    );
  const discountReduction = Math.max(explicitDiscount, discountAmountsTotal, pretaxDiscountsTotal);
  const otherCreditsTotal = (line.pretax_credit_amounts ?? [])
    .filter(entry => entry.type !== 'discount')
    .reduce(
      (total, entry) => total + (Number.isFinite(entry.amount) ? Math.max(0, entry.amount) : 0),
      0
    );
  return Math.max(0, amount - discountReduction - otherCreditsTotal);
}

function getCreditNotePrePostNetAmounts(
  creditNote: PaidSeatCoverageCreditNote,
  totalNetCreditCents: number
): { prePaymentCents: number; postPaymentCents: number } {
  const preRaw =
    typeof creditNote.pre_payment_amount === 'number' &&
    Number.isFinite(creditNote.pre_payment_amount)
      ? Math.max(0, creditNote.pre_payment_amount)
      : null;
  const postRaw =
    typeof creditNote.post_payment_amount === 'number' &&
    Number.isFinite(creditNote.post_payment_amount)
      ? Math.max(0, creditNote.post_payment_amount)
      : null;

  if (preRaw != null || postRaw != null) {
    const splitTotal = (preRaw ?? 0) + (postRaw ?? 0);
    if (splitTotal > 0) {
      const prePaymentCents = Math.min(
        totalNetCreditCents,
        Math.max(0, Math.round((totalNetCreditCents * (preRaw ?? 0)) / splitTotal))
      );
      return { prePaymentCents, postPaymentCents: totalNetCreditCents - prePaymentCents };
    }
  }
  if (creditNote.type === 'pre_payment') {
    return { prePaymentCents: totalNetCreditCents, postPaymentCents: 0 };
  }
  return { prePaymentCents: 0, postPaymentCents: totalNetCreditCents };
}

function disputeFundsWithdrawn(dispute: Pick<Stripe.Dispute, 'balance_transactions'>): boolean {
  const transactions = dispute.balance_transactions ?? [];
  if (!Array.isArray(transactions) || transactions.length === 0) return false;
  let netAmount = 0;
  for (const transaction of transactions) {
    if (!transaction || typeof transaction !== 'object') return true;
    const amount =
      typeof transaction.amount === 'number'
        ? transaction.amount
        : typeof transaction.net === 'number'
          ? transaction.net
          : 0;
    netAmount += amount;
  }
  return netAmount < 0;
}

function referenceId(reference: string | { id: string } | null | undefined): string | null {
  if (!reference) return null;
  return typeof reference === 'string' ? reference : reference.id;
}

function toIsoTimestamp(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

function getServiceFeeChargedMinor(invoiceLines: readonly Stripe.InvoiceLineItem[]): number {
  let chargedFeeMinor = 0;
  for (const line of invoiceLines) {
    if (!isServiceFeeInvoiceLine(line)) continue;
    if (Number.isFinite(line.amount) && line.amount > 0) {
      chargedFeeMinor += line.amount;
    }
  }
  return chargedFeeMinor;
}

function getVerifiedFeeOnlyRefundIds(
  chargeRefunds: readonly PaidSeatCoverageChargeRefundEvidence[],
  chargedFeeMinor: number
): ReadonlySet<string> {
  const verifiedIds = new Set<string>();
  let verifiedTotalMinor = 0;
  for (const evidence of chargeRefunds) {
    const verifiedForCharge = getVerifiedServiceFeeOnlyRefundIds({
      charge: evidence.charge,
      chargedFeeMinor,
      refunds: evidence.refunds,
    });
    if (verifiedForCharge.size === 0) continue;
    for (const refund of evidence.refunds) {
      if (!verifiedForCharge.has(refund.id)) continue;
      verifiedIds.add(refund.id);
      if (typeof refund.amount === 'number' && Number.isFinite(refund.amount)) {
        verifiedTotalMinor += Math.max(0, refund.amount);
      }
    }
  }
  if (verifiedTotalMinor > chargedFeeMinor) return new Set();
  return verifiedIds;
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
  const seatLines = new Map<string, { quantity: number; remainingCents: number }>();
  const invoiceCurrency = invoice.currency || 'usd';
  let seatNetAmountCents = 0;
  let nonSeatNetAmountCents = 0;
  let hasNonSeatLine = false;

  for (const line of invoiceLines) {
    const lineNet = getSeatLineNetAmountMinor(line, invoiceCurrency);
    if (isSeatInvoiceLine(line)) {
      seatLineIds.add(line.id);
      seatNetAmountCents += lineNet;
      seatLines.set(line.id, {
        quantity: line.quantity ?? 0,
        remainingCents: Math.max(0, lineNet),
      });
    } else {
      nonSeatNetAmountCents += lineNet;
      if ((line.amount ?? 0) !== 0 || lineNet !== 0) {
        hasNonSeatLine = true;
      }
    }
  }

  const getRemainingPaidSeatQuantity = (): number => {
    let quantity = 0;
    for (const line of seatLines.values()) {
      if (line.remainingCents > 0) quantity += line.quantity;
    }
    return quantity;
  };

  const chargedFeeMinor = getServiceFeeChargedMinor(invoiceLines);
  const verifiedFeeOnlyRefundIds = getVerifiedFeeOnlyRefundIds(
    input.chargeRefunds ?? [],
    chargedFeeMinor
  );

  let preSeatCreditCents = 0;
  let preNonSeatCreditCents = 0;
  let creditReductionCents = 0;
  let refundReductionCents = 0;
  let disputeReductionCents = 0;
  let unattributedReduction = false;
  let openDispute = false;
  let lostDispute = false;
  let withdrawnFundsDispute = false;
  const linkedRefundAmounts = new Map<string, { amount: number; full: boolean }>();

  type CreditNoteEntry = {
    lineId: string | null;
    amount: number;
    attribution: 'seat' | 'non_seat' | 'unattributed';
  };

  for (const creditNote of creditNotes) {
    if (creditNote.status === 'void') continue;
    for (const refund of creditNote.refunds ?? []) {
      const refundId = referenceId(refund.refund);
      if (!refundId) continue;
      const existing = linkedRefundAmounts.get(refundId) ?? { amount: 0, full: false };
      if (typeof refund.amount_refunded === 'number' && Number.isFinite(refund.amount_refunded)) {
        existing.amount += Math.max(0, refund.amount_refunded);
      } else {
        existing.full = true;
      }
      linkedRefundAmounts.set(refundId, existing);
    }

    const rawLines = creditNote.lines ?? [];
    const entries: CreditNoteEntry[] = [];
    if (rawLines.length === 0) {
      const amount = Number.isFinite(creditNote.amount) ? Math.max(0, creditNote.amount) : 0;
      if (amount > 0) entries.push({ lineId: null, amount, attribution: 'unattributed' });
    } else {
      for (const line of rawLines) {
        const amount = getNetCreditNoteLineAmount(line);
        if (amount <= 0) continue;
        const invoiceLineId = line.invoice_line_item ?? null;
        if (invoiceLineId && invoiceLineIds.has(invoiceLineId)) {
          entries.push({
            lineId: invoiceLineId,
            amount,
            attribution: seatLineIds.has(invoiceLineId) ? 'seat' : 'non_seat',
          });
        } else {
          entries.push({ lineId: null, amount, attribution: 'unattributed' });
        }
      }
    }
    if (entries.length === 0) continue;

    const totalNetCreditCents = entries.reduce((total, entry) => total + entry.amount, 0);
    const { prePaymentCents, postPaymentCents } = getCreditNotePrePostNetAmounts(
      creditNote,
      totalNetCreditCents
    );
    const reduceSeatLine = (entry: CreditNoteEntry, amount: number) => {
      if (!entry.lineId) return;
      const seatLine = seatLines.get(entry.lineId);
      if (seatLine) {
        seatLine.remainingCents = Math.max(0, seatLine.remainingCents - amount);
      }
    };
    const hasSeatEntry = entries.some(entry => entry.attribution === 'seat');
    const hasNonSeatEntry = entries.some(entry => entry.attribution === 'non_seat');
    const hasUnattributedEntry = entries.some(entry => entry.attribution === 'unattributed');

    if (prePaymentCents > 0 && postPaymentCents > 0) {
      if ((hasSeatEntry && hasNonSeatEntry) || (hasNonSeatLine && hasUnattributedEntry)) {
        unattributedReduction = true;
        continue;
      }
      if (hasNonSeatEntry) {
        preNonSeatCreditCents += prePaymentCents;
        continue;
      }
      preSeatCreditCents += prePaymentCents;
      creditReductionCents += postPaymentCents;
      for (const entry of entries) {
        if (entry.attribution === 'seat') reduceSeatLine(entry, entry.amount);
      }
      continue;
    }

    if (prePaymentCents > 0) {
      for (const entry of entries) {
        if (entry.attribution === 'seat') {
          preSeatCreditCents += entry.amount;
          reduceSeatLine(entry, entry.amount);
        } else if (entry.attribution === 'non_seat') {
          preNonSeatCreditCents += entry.amount;
        } else if (hasNonSeatLine) {
          unattributedReduction = true;
        } else {
          preSeatCreditCents += entry.amount;
        }
      }
      continue;
    }

    for (const entry of entries) {
      if (entry.attribution === 'seat') {
        creditReductionCents += entry.amount;
        reduceSeatLine(entry, entry.amount);
      } else if (entry.attribution === 'non_seat') {
        continue;
      } else if (hasNonSeatLine) {
        unattributedReduction = true;
      } else {
        creditReductionCents += entry.amount;
      }
    }
  }

  let standaloneRefundTotalCents = 0;
  for (const refund of refunds) {
    if (!COUNTED_REFUND_STATUSES.has(refund.status ?? '')) continue;
    if (verifiedFeeOnlyRefundIds.has(refund.id)) continue;
    const refundAmount = Math.max(0, refund.amount ?? 0);
    const linked = linkedRefundAmounts.get(refund.id);
    const linkedAmount = linked?.full
      ? refundAmount
      : Math.min(refundAmount, Math.max(0, linked?.amount ?? 0));
    standaloneRefundTotalCents += Math.max(0, refundAmount - linkedAmount);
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
    const fundsWithdrawn = disputeFundsWithdrawn(dispute);
    if (FAVORABLE_DISPUTE_STATUSES.has(dispute.status)) {
      if (fundsWithdrawn) {
        withdrawnFundsDispute = true;
        disputeReductionCents += dispute.amount ?? 0;
      }
      continue;
    }
    if (dispute.status === 'lost') {
      lostDispute = true;
    } else {
      openDispute = true;
    }
    disputeReductionCents += dispute.amount ?? 0;
  }

  const paymentEvidenceComplete = input.paymentEvidenceComplete ?? true;
  const settledPaidCents = Number.isFinite(invoice.amount_paid)
    ? Math.max(0, invoice.amount_paid)
    : 0;
  const expectedSeatCents = Math.max(0, seatNetAmountCents - preSeatCreditCents);
  const expectedNonSeatCents = Math.max(0, nonSeatNetAmountCents - preNonSeatCreditCents);
  let settledSeatCents = 0;
  let unattributedSettlement = false;
  if (expectedSeatCents > 0) {
    if (expectedNonSeatCents <= 0) {
      settledSeatCents = Math.min(expectedSeatCents, settledPaidCents);
    } else if (settledPaidCents >= expectedSeatCents + expectedNonSeatCents) {
      settledSeatCents = Math.min(expectedSeatCents, settledPaidCents);
    } else {
      // An invoice-level credit with no line attribution on a mixed invoice
      // cannot prove whether the settled payment covered seats or add-ons.
      unattributedSettlement = true;
    }
  }
  const reductionsCents = creditReductionCents + refundReductionCents + disputeReductionCents;
  const netPaidAmountCents = paymentEvidenceComplete
    ? Math.max(0, settledSeatCents - reductionsCents)
    : 0;
  const paidSeatQuantity = getRemainingPaidSeatQuantity();

  const servicePeriod = getSeatServicePeriodSeconds(invoiceLines);
  const fallbackStartSeconds = Number.isFinite(invoice.period_start)
    ? invoice.period_start
    : invoice.created;
  const fallbackEndSeconds = Number.isFinite(invoice.period_end)
    ? invoice.period_end
    : fallbackStartSeconds;
  const periodStartSeconds = servicePeriod?.start ?? fallbackStartSeconds;
  const periodEndSeconds = servicePeriod?.end ?? fallbackEndSeconds;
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
  } else if (!paymentEvidenceComplete) {
    revoke('payment_evidence_incomplete');
  } else if (unattributedReduction || unattributedSettlement) {
    revoke('unattributed_payment_reduction');
  } else if (lostDispute) {
    revoke('dispute_lost');
  } else if (openDispute) {
    revoke('dispute_open');
  } else if (withdrawnFundsDispute) {
    revoke('dispute_funds_withdrawn');
  } else if (settledPaidCents <= 0) {
    revoke('no_settled_payment');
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
    paidSeatQuantity: netPaidAmountCents > 0 ? paidSeatQuantity : 0,
    netPaidAmountCents,
    subscriptionStatus: subscription.status,
    subscriptionEnded,
    status,
    revokedReason,
  };
}
