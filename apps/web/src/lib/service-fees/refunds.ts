import 'server-only';

import { captureException } from '@sentry/nextjs';
import type Stripe from 'stripe';

import {
  AdminSlackNotificationError,
  sendAdminSlackNotification,
} from '@kilocode/web-shared/lib/slack/admin-notifications';
import {
  isSafePreSettlementCreditNoteId,
  isServiceFeeTerminalOmittedOutcome,
  observeServiceFeeAssessmentRefunds,
  sanitizeServiceFeeAssessmentMetadata,
  summarizeServiceFeePreSettlementRefunds,
  type ServiceFeeAssessmentMetadataUpdate,
  type ServiceFeeAssessmentRecord,
  type ServiceFeeAssessmentStore,
} from '@kilocode/web-shared/lib/service-fees/assessments';
import {
  SERVICE_FEE_ASSESSMENT_METADATA_KEYS,
  SERVICE_FEE_REFUND_ALLOCATION_UNRESOLVED,
  type ServiceFeeAssessmentMetadata,
  type ServiceFeePreSettlementCreditNoteRefund,
} from '@kilocode/web-shared/lib/service-fees/constants';
import {
  isCountedRefund,
  parseServiceFeeRefundAllocationMetadata,
  type ServiceFeeRefundAllocation,
  type ServiceFeeRefundPage,
} from '@kilocode/web-shared/lib/service-fees/refund-allocation';
import {
  getInvoiceLineInvoiceItemId,
  isKiloClawInvoiceLine,
  isSeatInvoiceLine,
  isServiceFeeInvoiceLine,
} from '@kilocode/web-shared/lib/service-fees/stripe-lines';

export {
  buildServiceFeeRefundAllocationMetadata,
  isCountedRefund,
  isLiveRefund,
  isServiceFeeOnlyRefundedCharge,
  listAllChargeRefunds,
  parseServiceFeeRefundAllocationMetadata,
  SERVICE_FEE_REFUND_FEE_METADATA_KEY,
  SERVICE_FEE_REFUND_PRODUCT_METADATA_KEY,
  type ServiceFeeRefundAllocation,
  type ServiceFeeRefundPage,
} from '@kilocode/web-shared/lib/service-fees/refund-allocation';

export { SERVICE_FEE_REFUND_ALLOCATION_UNRESOLVED };
export const SERVICE_FEE_REFUND_ALLOCATION_UNRESOLVED_SENTRY_TAG =
  'service_fee_refund_allocation_unresolved';
const SERVICE_FEE_PRE_SETTLEMENT_CREDIT_NOTE_SENTRY_TAG =
  'service_fee_pre_settlement_credit_note_observation';

const PAGE_SIZE = 100;

export class ServiceFeeObservationNotReadyError extends Error {
  readonly name = 'ServiceFeeObservationNotReadyError';

  constructor(readonly assessmentKey: string) {
    super(
      `service fee assessment ${assessmentKey} cannot record product or fee observation until settlement`
    );
  }
}

export type ServiceFeeStripeReference = string | { id: string } | null | undefined;

export type ServiceFeeRefundAssessmentStore = ServiceFeeAssessmentStore & {
  findByStripeInvoiceId(stripeInvoiceId: string): Promise<ServiceFeeAssessmentRecord | null>;
  findByStripePaymentIntentId(
    stripePaymentIntentId: string
  ): Promise<ServiceFeeAssessmentRecord | null>;
  findByStripeChargeId(stripeChargeId: string): Promise<ServiceFeeAssessmentRecord | null>;
};

export type ServiceFeeCreditNoteObservation = Pick<
  Stripe.CreditNote,
  'id' | 'invoice' | 'status' | 'lines'
> & {
  amount?: number;
  refunds?: Array<{ amount_refunded?: number | null }> | null;
};

export type ServiceFeeRefundStripeClient = {
  refunds: {
    list(params: {
      charge: string;
      limit?: number;
      starting_after?: string;
    }): Promise<ServiceFeeRefundPage<Stripe.Refund>>;
  };
  creditNotes?: {
    list(params: {
      invoice: string;
      limit?: number;
      starting_after?: string;
    }): Promise<ServiceFeeRefundPage<ServiceFeeCreditNoteObservation>>;
    listLineItems(
      id: string,
      params?: { limit?: number; starting_after?: string }
    ): Promise<ServiceFeeRefundPage<Stripe.CreditNoteLineItem>>;
  };
  invoices?: {
    listLineItems(
      invoiceId: string,
      params?: Stripe.InvoiceListLineItemsParams
    ): Promise<ServiceFeeRefundPage<Stripe.InvoiceLineItem>>;
  };
};

export type ServiceFeeChargeRefundObservation = {
  id: string;
  amount: number;
  amount_refunded: number;
  payment_intent?: ServiceFeeStripeReference;
  invoice?: ServiceFeeStripeReference;
  refunds?: ServiceFeeRefundPage<Stripe.Refund> | null;
  metadata?: Stripe.Metadata | null;
};

export type ServiceFeeRefundObservationStatus = 'ignored' | 'full' | 'allocated' | 'unresolved';

export type ServiceFeeRefundObservationResult = {
  status: ServiceFeeRefundObservationStatus;
  assessment: ServiceFeeAssessmentRecord | null;
  refundedGrossMinor: number;
  refundedProductMinor: number;
  refundedFeeMinor: number;
  createdStripeRefund: false;
};

export type UnresolvedServiceFeeRefundAllocationAlertInput = {
  assessmentKey: string;
  flow: ServiceFeeAssessmentRecord['flow'];
  kiloUserId?: string | null;
  organizationId?: string | null;
  stripeCheckoutSessionId?: string | null;
  stripeInvoiceId?: string | null;
  stripePaymentIntentId?: string | null;
  stripeChargeId?: string | null;
  refundedGrossMinor: number;
  chargeAmountMinor: number;
  settledProductMinor: number;
  chargedFeeMinor: number;
  currency: string;
  observedAt: Date | string;
};

export type ServiceFeeRefundObservationDependencies = {
  sendAlert?: (input: UnresolvedServiceFeeRefundAllocationAlertInput) => Promise<void>;
  captureException?: typeof captureException;
};

export function stripeReferenceId(reference: ServiceFeeStripeReference): string | null {
  if (typeof reference === 'string') {
    return reference.trim() ? reference : null;
  }
  if (reference && typeof reference.id === 'string' && reference.id.trim()) {
    return reference.id;
  }
  return null;
}

export async function resolveServiceFeeAssessmentFromStripeRefs(params: {
  store: ServiceFeeRefundAssessmentStore;
  chargeId?: string | null;
  paymentIntentId?: string | null;
  invoiceId?: string | null;
}): Promise<ServiceFeeAssessmentRecord | null> {
  if (params.chargeId) {
    const byCharge = await params.store.findByStripeChargeId(params.chargeId);
    if (byCharge) return byCharge;
  }
  if (params.paymentIntentId) {
    const byPaymentIntent = await params.store.findByStripePaymentIntentId(params.paymentIntentId);
    if (byPaymentIntent) return byPaymentIntent;
  }
  if (params.invoiceId) {
    const byInvoice = await params.store.findByStripeInvoiceId(params.invoiceId);
    if (byInvoice) return byInvoice;
  }
  return null;
}

/**
 * Observe `charge.refunded`. Never creates a Stripe refund. Full remaining
 * no-amount Kilo refunds are treated as full product+fee once cumulative gross
 * equals the charge amount.
 *
 * An existing unsettled assessment still records `refundedGrossMinor`. Product
 * and fee columns cannot be written until settlement without violating refund
 * caps, so this throws for webhook retry after persisting the gross.
 */
export async function observeServiceFeeChargeRefunded(params: {
  store: ServiceFeeRefundAssessmentStore;
  charge: ServiceFeeChargeRefundObservation;
  stripe?: ServiceFeeRefundStripeClient;
  trustedAllocation?: ServiceFeeRefundAllocation | null;
  now?: Date;
  deps?: ServiceFeeRefundObservationDependencies;
}): Promise<ServiceFeeRefundObservationResult> {
  const assessment = await resolveServiceFeeAssessmentFromStripeRefs({
    store: params.store,
    chargeId: params.charge.id,
    paymentIntentId: stripeReferenceId(params.charge.payment_intent),
    invoiceId: stripeReferenceId(params.charge.invoice),
  });
  if (!assessment) {
    return ignoredResult(null, params.charge.amount_refunded);
  }
  if (!assessment.settledAt) {
    const refundedGrossMinor = Math.max(0, params.charge.amount_refunded);
    const isFullRefund = params.charge.amount > 0 && refundedGrossMinor >= params.charge.amount;
    const terminal = isServiceFeeTerminalOmittedOutcome(assessment.outcome);
    const metadataFor = (
      existingMetadata: ServiceFeeAssessmentMetadata
    ): ServiceFeeAssessmentMetadata => {
      const metadata = buildPreSettlementBaseMetadata(assessment, existingMetadata);
      metadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CHARGE_REFUNDED_GROSS] =
        Math.max(
          metadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CHARGE_REFUNDED_GROSS] ?? 0,
          refundedGrossMinor
        );
      const effectiveGrossMinor = preSettlementEffectiveGrossMinor(metadata);
      if (!isFullRefund && !terminal && effectiveGrossMinor > 0) {
        metadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.REFUND_ALLOCATION_UNRESOLVED] = true;
      } else {
        delete metadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.REFUND_ALLOCATION_UNRESOLVED];
      }
      return metadata;
    };
    const updated = await persistRefundObservation({
      store: params.store,
      assessment,
      refundedGrossMinor: existing =>
        Math.max(
          existing.refundedGrossMinor,
          preSettlementEffectiveGrossMinor(metadataFor(existing.metadata))
        ),
      refundedProductMinor: assessment.refundedProductMinor,
      refundedFeeMinor: assessment.refundedFeeMinor,
      metadata: metadataFor,
      now: params.now,
    });
    if (terminal) {
      return ignoredResult(updated, refundedGrossMinor);
    }
    throw new ServiceFeeObservationNotReadyError(assessment.assessmentKey);
  }

  const refundedGrossMinor = Math.max(0, params.charge.amount_refunded);
  const isFullRefund = params.charge.amount > 0 && refundedGrossMinor >= params.charge.amount;
  let refunds: { items: Stripe.Refund[]; complete: boolean };
  try {
    refunds = await listChargeRefunds(params.charge, params.stripe);
  } catch {
    refunds = { items: params.charge.refunds?.data ?? [], complete: false };
  }

  let allocation: ServiceFeeRefundAllocation | null = null;
  let complete = false;

  if (isFullRefund) {
    allocation = {
      productMinor: assessment.settledProductMinor,
      feeMinor: assessment.chargedFeeMinor,
    };
    complete = true;
  } else if (params.trustedAllocation) {
    allocation = params.trustedAllocation;
    complete = true;
  } else if (refunds.complete) {
    const fromRefundMetadata = sumRefundMetadataAllocations(refunds.items);
    if (fromRefundMetadata) {
      allocation = fromRefundMetadata;
      complete = true;
    }
  }

  if (!complete) {
    try {
      const fromCreditNotes = await collectCreditNoteAllocations({
        assessment,
        invoiceId: stripeReferenceId(params.charge.invoice) ?? assessment.stripeInvoiceId,
        stripe: params.stripe,
      });
      if (
        fromCreditNotes.complete &&
        (fromCreditNotes.allocation.productMinor > 0 || fromCreditNotes.allocation.feeMinor > 0)
      ) {
        allocation = fromCreditNotes.allocation;
        complete = true;
      }
    } catch {
      // Listing credit notes or invoice lines is supporting evidence only.
      // A Stripe follow-up failure must not block recording the observed gross.
    }
  }

  if (!complete || !allocation) {
    const unresolved = await persistRefundObservation({
      store: params.store,
      assessment,
      refundedGrossMinor: existing =>
        Math.max(
          existing.refundedGrossMinor,
          refundedGrossMinor,
          summarizeServiceFeePreSettlementRefunds(existing).effectiveGrossMinor
        ),
      refundedProductMinor: assessment.refundedProductMinor,
      refundedFeeMinor: assessment.refundedFeeMinor,
      unresolved: true,
      now: params.now,
    });
    await emitUnresolvedAllocationAlert(unresolved, params.charge, params.deps);
    return {
      status: 'unresolved',
      assessment: unresolved,
      refundedGrossMinor: unresolved.refundedGrossMinor,
      refundedProductMinor: unresolved.refundedProductMinor,
      refundedFeeMinor: unresolved.refundedFeeMinor,
      createdStripeRefund: false,
    };
  }

  const applied = applyAllocation(assessment, allocation);
  const updated = await persistRefundObservation({
    store: params.store,
    assessment,
    refundedGrossMinor: existing =>
      Math.max(
        existing.refundedGrossMinor,
        refundedGrossMinor,
        summarizeServiceFeePreSettlementRefunds(existing).effectiveGrossMinor
      ),
    refundedProductMinor: applied.productMinor,
    refundedFeeMinor: applied.feeMinor,
    unresolved: false,
    metadata: clearPreSettlementRefundMetadata,
    now: params.now,
  });

  return {
    status: isFullRefund ? 'full' : 'allocated',
    assessment: updated,
    refundedGrossMinor: updated.refundedGrossMinor,
    refundedProductMinor: updated.refundedProductMinor,
    refundedFeeMinor: updated.refundedFeeMinor,
    createdStripeRefund: false,
  };
}

/**
 * Observe `credit_note.created` / `credit_note.updated`. Known invoice-line
 * allocations are cumulative and idempotent. Unknown lines are ignored.
 */
export async function observeServiceFeeCreditNote(params: {
  store: ServiceFeeRefundAssessmentStore;
  creditNote: ServiceFeeCreditNoteObservation;
  stripe?: ServiceFeeRefundStripeClient;
  now?: Date;
  deps?: ServiceFeeRefundObservationDependencies;
}): Promise<ServiceFeeRefundObservationResult> {
  const invoiceId = stripeReferenceId(params.creditNote.invoice);
  const assessment = await resolveServiceFeeAssessmentFromStripeRefs({
    store: params.store,
    invoiceId,
  });
  if (!assessment || !invoiceId) {
    return ignoredResult(assessment, assessment?.refundedGrossMinor ?? 0);
  }
  if (!assessment.settledAt) {
    const buildObservation = await observePreSettlementCreditNoteRefund({
      assessment,
      invoiceId,
      creditNote: params.creditNote,
      stripe: params.stripe,
      deps: params.deps,
    });
    const unresolvedKey = SERVICE_FEE_ASSESSMENT_METADATA_KEYS.REFUND_ALLOCATION_UNRESOLVED;
    await persistRefundObservation({
      store: params.store,
      assessment,
      refundedProductMinor: assessment.refundedProductMinor,
      refundedFeeMinor: assessment.refundedFeeMinor,
      metadata: existingMetadata => {
        const observed = buildObservation(existingMetadata);
        const nextMetadata = sanitizeServiceFeeAssessmentMetadata(observed.metadata);
        if (observed.effectiveGrossMinor > 0) {
          nextMetadata[unresolvedKey] = true;
        } else {
          delete nextMetadata[unresolvedKey];
        }
        return nextMetadata;
      },
      now: params.now,
    });
    throw new ServiceFeeObservationNotReadyError(assessment.assessmentKey);
  }

  const collected = await collectCreditNoteAllocations({
    assessment,
    invoiceId,
    stripe: params.stripe,
    currentCreditNote: params.creditNote,
  });
  if (
    !collected.complete &&
    collected.allocation.productMinor === 0 &&
    collected.allocation.feeMinor === 0
  ) {
    return {
      status: 'ignored',
      assessment,
      refundedGrossMinor: assessment.refundedGrossMinor,
      refundedProductMinor: assessment.refundedProductMinor,
      refundedFeeMinor: assessment.refundedFeeMinor,
      createdStripeRefund: false,
    };
  }

  const applied = applyAllocation(assessment, collected.allocation);
  const updated = await persistRefundObservation({
    store: params.store,
    assessment,
    refundedGrossMinor: existing =>
      Math.max(
        existing.refundedGrossMinor,
        preSettlementEffectiveGrossExcludingCreditNotes(
          existing.metadata,
          collected.voidedCreditNoteIds
        ),
        collected.allocation.productMinor + collected.allocation.feeMinor
      ),
    refundedProductMinor: applied.productMinor,
    refundedFeeMinor: applied.feeMinor,
    unresolved: false,
    metadata: clearPreSettlementRefundMetadata,
    now: params.now,
  });

  return {
    status: 'allocated',
    assessment: updated,
    refundedGrossMinor: updated.refundedGrossMinor,
    refundedProductMinor: updated.refundedProductMinor,
    refundedFeeMinor: updated.refundedFeeMinor,
    createdStripeRefund: false,
  };
}

export function buildUnresolvedServiceFeeRefundAllocationAlertText(
  input: UnresolvedServiceFeeRefundAllocationAlertInput
): string {
  return [
    'Service fee refund allocation unresolved',
    `assessment_key=${input.assessmentKey}`,
    `flow=${input.flow}`,
    `owner_id=${nonEmpty(input.organizationId) ?? nonEmpty(input.kiloUserId) ?? 'unknown'}`,
    `stripe_checkout_session_id=${nonEmpty(input.stripeCheckoutSessionId) ?? 'none'}`,
    `stripe_invoice_id=${nonEmpty(input.stripeInvoiceId) ?? 'none'}`,
    `stripe_payment_intent_id=${nonEmpty(input.stripePaymentIntentId) ?? 'none'}`,
    `stripe_charge_id=${nonEmpty(input.stripeChargeId) ?? 'none'}`,
    `refunded_gross_minor=${input.refundedGrossMinor}`,
    `charge_amount_minor=${input.chargeAmountMinor}`,
    `settled_product_minor=${input.settledProductMinor}`,
    `charged_fee_minor=${input.chargedFeeMinor}`,
    `currency=${input.currency}`,
    `failure_code=${SERVICE_FEE_REFUND_ALLOCATION_UNRESOLVED}`,
    `observed_at=${toIsoTimestamp(input.observedAt)}`,
  ].join('\n');
}

/**
 * Apply a refund observed before settlement. Only a full gross refund can be
 * reconstructed from persisted columns; partial allocations wait for webhook
 * retry after `settled_at` is written.
 */
export async function applyDeferredServiceFeeRefunds(params: {
  store: ServiceFeeAssessmentStore;
  assessment: ServiceFeeAssessmentRecord;
  now?: Date;
}): Promise<ServiceFeeAssessmentRecord> {
  const assessment = params.assessment;
  if (!assessment.settledAt) return assessment;
  const refundSummary = summarizeServiceFeePreSettlementRefunds(assessment);
  if (
    assessment.grossPaidMinor <= 0 ||
    refundSummary.effectiveGrossMinor < assessment.grossPaidMinor
  ) {
    return assessment;
  }
  if (
    assessment.refundedProductMinor === assessment.settledProductMinor &&
    assessment.refundedFeeMinor === assessment.chargedFeeMinor
  ) {
    return assessment;
  }

  return persistRefundObservation({
    store: params.store,
    assessment,
    refundedGrossMinor: existing =>
      Math.max(existing.refundedGrossMinor, refundSummary.effectiveGrossMinor),
    refundedProductMinor: assessment.settledProductMinor,
    refundedFeeMinor: assessment.chargedFeeMinor,
    unresolved: false,
    metadata: clearPreSettlementRefundMetadata,
    now: params.now,
  });
}

export async function sendUnresolvedServiceFeeRefundAllocationAlert(
  input: UnresolvedServiceFeeRefundAllocationAlertInput,
  deps: ServiceFeeRefundObservationDependencies = {}
): Promise<void> {
  const sendNotification = deps.sendAlert
    ? async (alertInput: UnresolvedServiceFeeRefundAllocationAlertInput) => {
        await deps.sendAlert?.(alertInput);
      }
    : async (alertInput: UnresolvedServiceFeeRefundAllocationAlertInput) => {
        await sendAdminSlackNotification({
          text: buildUnresolvedServiceFeeRefundAllocationAlertText(alertInput),
          unfurl_links: false,
          unfurl_media: false,
        });
      };
  const capture = deps.captureException ?? captureException;

  try {
    await sendNotification(input);
  } catch (error) {
    const isSlackError = error instanceof AdminSlackNotificationError;
    capture(isSlackError ? error : new Error('Admin Slack notification failed'), {
      tags: { source: SERVICE_FEE_REFUND_ALLOCATION_UNRESOLVED_SENTRY_TAG },
      extra: {
        kind: isSlackError ? error.kind : 'unexpected',
        status: isSlackError ? (error.status ?? null) : null,
        assessmentKey: input.assessmentKey,
        flow: input.flow,
        failureCode: SERVICE_FEE_REFUND_ALLOCATION_UNRESOLVED,
      },
    });
  }
}

function applyAllocation(
  assessment: ServiceFeeAssessmentRecord,
  allocation: ServiceFeeRefundAllocation
): ServiceFeeRefundAllocation {
  return {
    productMinor: Math.max(
      assessment.refundedProductMinor,
      Math.min(allocation.productMinor, assessment.settledProductMinor)
    ),
    feeMinor: Math.max(
      assessment.refundedFeeMinor,
      Math.min(allocation.feeMinor, assessment.chargedFeeMinor)
    ),
  };
}

async function persistRefundObservation(params: {
  store: ServiceFeeAssessmentStore;
  assessment: ServiceFeeAssessmentRecord;
  refundedGrossMinor?: number | ((existing: ServiceFeeAssessmentRecord) => number);
  refundedProductMinor: number;
  refundedFeeMinor: number;
  unresolved?: boolean;
  metadata?: ServiceFeeAssessmentMetadataUpdate;
  now?: Date;
}): Promise<ServiceFeeAssessmentRecord> {
  return observeServiceFeeAssessmentRefunds({
    store: params.store,
    assessmentKey: params.assessment.assessmentKey,
    refundedProductMinor: params.refundedProductMinor,
    refundedFeeMinor: params.refundedFeeMinor,
    ...(params.refundedGrossMinor === undefined
      ? {}
      : { refundedGrossMinor: params.refundedGrossMinor }),
    ...(params.unresolved === undefined ? {} : { unresolved: params.unresolved }),
    ...(params.metadata === undefined ? {} : { metadata: params.metadata }),
    expectedSettledAt: params.assessment.settledAt,
    now: params.now,
  });
}

async function emitUnresolvedAllocationAlert(
  assessment: ServiceFeeAssessmentRecord,
  charge: ServiceFeeChargeRefundObservation,
  deps: ServiceFeeRefundObservationDependencies | undefined
): Promise<void> {
  const input: UnresolvedServiceFeeRefundAllocationAlertInput = {
    assessmentKey: assessment.assessmentKey,
    flow: assessment.flow,
    kiloUserId: assessment.kiloUserId,
    organizationId: assessment.organizationId,
    stripeCheckoutSessionId: assessment.stripeCheckoutSessionId,
    stripeInvoiceId: assessment.stripeInvoiceId,
    stripePaymentIntentId: assessment.stripePaymentIntentId,
    stripeChargeId: assessment.stripeChargeId ?? charge.id,
    refundedGrossMinor: assessment.refundedGrossMinor,
    chargeAmountMinor: charge.amount,
    settledProductMinor: assessment.settledProductMinor,
    chargedFeeMinor: assessment.chargedFeeMinor,
    currency: assessment.currency,
    observedAt: new Date(),
  };

  if (deps?.sendAlert) {
    try {
      await deps.sendAlert(input);
    } catch (error) {
      const capture = deps.captureException ?? captureException;
      capture(error instanceof Error ? error : new Error('Admin Slack notification failed'), {
        tags: { source: SERVICE_FEE_REFUND_ALLOCATION_UNRESOLVED_SENTRY_TAG },
        extra: {
          kind: 'unexpected',
          status: null,
          assessmentKey: assessment.assessmentKey,
          flow: assessment.flow,
          failureCode: SERVICE_FEE_REFUND_ALLOCATION_UNRESOLVED,
        },
      });
    }
    return;
  }

  await sendUnresolvedServiceFeeRefundAllocationAlert(input, deps);
}

async function listChargeRefunds(
  charge: ServiceFeeChargeRefundObservation,
  stripe: ServiceFeeRefundStripeClient | undefined
): Promise<{ items: Stripe.Refund[]; complete: boolean }> {
  if (charge.refunds && !charge.refunds.has_more) {
    return { items: charge.refunds.data, complete: true };
  }
  if (!stripe) {
    return { items: charge.refunds?.data ?? [], complete: false };
  }

  const items = await listAllPages(startingAfter =>
    stripe.refunds.list({
      charge: charge.id,
      limit: PAGE_SIZE,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    })
  );
  return { items, complete: true };
}

function sumRefundMetadataAllocations(
  refunds: readonly Stripe.Refund[]
): ServiceFeeRefundAllocation | null {
  const counted = refunds.filter(isCountedRefund);
  if (counted.length === 0) return null;

  let productMinor = 0;
  let feeMinor = 0;
  for (const refund of counted) {
    const allocation = parseServiceFeeRefundAllocationMetadata(refund.metadata);
    if (!allocation) return null;
    productMinor += allocation.productMinor;
    feeMinor += allocation.feeMinor;
  }
  return { productMinor, feeMinor };
}

function buildPreSettlementBaseMetadata(
  assessment: ServiceFeeAssessmentRecord,
  existingMetadata: ServiceFeeAssessmentMetadata = assessment.metadata
): ServiceFeeAssessmentMetadata {
  const metadata = sanitizeServiceFeeAssessmentMetadata(existingMetadata);
  if (
    metadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CHARGE_REFUNDED_GROSS] ===
      undefined &&
    metadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CREDIT_NOTE_REFUNDS] ===
      undefined &&
    assessment.refundedGrossMinor > 0
  ) {
    metadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CHARGE_REFUNDED_GROSS] =
      assessment.refundedGrossMinor;
  }
  return metadata;
}

function clearPreSettlementRefundMetadata(
  existingMetadata: ServiceFeeAssessmentMetadata
): ServiceFeeAssessmentMetadata {
  const metadata = sanitizeServiceFeeAssessmentMetadata(existingMetadata);
  delete metadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CHARGE_REFUNDED_GROSS];
  delete metadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CREDIT_NOTE_REFUNDS];
  return metadata;
}

function preSettlementEffectiveGrossMinor(metadata: ServiceFeeAssessmentMetadata): number {
  const chargeGross =
    metadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CHARGE_REFUNDED_GROSS] ?? 0;
  const creditNotes =
    metadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CREDIT_NOTE_REFUNDS] ?? {};
  let creditNoteGross = 0;
  let creditNoteChargeRefunded = 0;
  for (const entry of Object.values(creditNotes)) {
    creditNoteGross += entry.grossMinor;
    creditNoteChargeRefunded += Math.min(
      entry.grossMinor,
      Math.max(0, entry.chargeRefundedMinor ?? 0)
    );
  }
  return (
    Math.max(chargeGross, creditNoteChargeRefunded) +
    Math.max(0, creditNoteGross - creditNoteChargeRefunded)
  );
}

function preSettlementEffectiveGrossExcludingCreditNotes(
  metadata: ServiceFeeAssessmentMetadata,
  excludedCreditNoteIds: ReadonlySet<string>
): number {
  const sanitized = sanitizeServiceFeeAssessmentMetadata(metadata);
  const ledger = sanitized[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CREDIT_NOTE_REFUNDS];
  if (ledger && excludedCreditNoteIds.size > 0) {
    const remainingLedger: Record<string, ServiceFeePreSettlementCreditNoteRefund> = {};
    for (const [id, entry] of Object.entries(ledger)) {
      if (excludedCreditNoteIds.has(id)) continue;
      setCreditNoteLedgerEntry(remainingLedger, id, entry);
    }
    sanitized[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CREDIT_NOTE_REFUNDS] =
      remainingLedger;
  }
  return preSettlementEffectiveGrossMinor(sanitized);
}

function capturePreSettlementCreditNoteError(
  params: {
    assessment: ServiceFeeAssessmentRecord;
    invoiceId: string;
    creditNote: ServiceFeeCreditNoteObservation;
    deps?: ServiceFeeRefundObservationDependencies;
  },
  error: unknown
): void {
  const capture = params.deps?.captureException ?? captureException;
  capture(
    error instanceof Error ? error : new Error('Pre-settlement credit-note observation failed'),
    {
      tags: { source: SERVICE_FEE_PRE_SETTLEMENT_CREDIT_NOTE_SENTRY_TAG },
      extra: {
        assessmentKey: params.assessment.assessmentKey,
        invoiceId: params.invoiceId,
        creditNoteId: params.creditNote.id,
      },
    }
  );
}

function setCreditNoteLedgerEntry(
  ledger: Record<string, ServiceFeePreSettlementCreditNoteRefund>,
  id: string,
  entry: ServiceFeePreSettlementCreditNoteRefund
): void {
  Object.defineProperty(ledger, id, {
    value: entry,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function deleteCreditNoteLedgerEntry(
  ledger: Record<string, ServiceFeePreSettlementCreditNoteRefund>,
  id: string
): void {
  if (Object.prototype.hasOwnProperty.call(ledger, id)) {
    delete ledger[id];
  }
}

function getCreditNoteLedgerEntry(
  ledger: Record<string, ServiceFeePreSettlementCreditNoteRefund>,
  id: string
): ServiceFeePreSettlementCreditNoteRefund | undefined {
  if (!Object.prototype.hasOwnProperty.call(ledger, id)) return undefined;
  return ledger[id];
}

type PreparedCreditNoteLines = {
  items: Stripe.CreditNoteLineItem[];
  complete: boolean;
  failed: boolean;
};

function creditNoteChargeRefundedMinor(
  note: ServiceFeeCreditNoteObservation,
  grossMinor: number
): number {
  if (!Array.isArray(note.refunds)) return 0;
  let refundedMinor = 0;
  for (const refund of note.refunds) {
    const amount = refund && typeof refund === 'object' ? refund.amount_refunded : undefined;
    if (typeof amount === 'number' && Number.isSafeInteger(amount) && amount >= 0) {
      refundedMinor += amount;
    } else {
      return grossMinor;
    }
  }
  return Math.min(grossMinor, refundedMinor);
}

function withChargeRefundedMinor(
  entry: ServiceFeePreSettlementCreditNoteRefund,
  chargeRefundedMinor: number
): ServiceFeePreSettlementCreditNoteRefund {
  return chargeRefundedMinor > 0 ? { ...entry, chargeRefundedMinor } : entry;
}

async function observePreSettlementCreditNoteRefund(params: {
  assessment: ServiceFeeAssessmentRecord;
  invoiceId: string;
  creditNote: ServiceFeeCreditNoteObservation;
  stripe?: ServiceFeeRefundStripeClient;
  deps?: ServiceFeeRefundObservationDependencies;
}): Promise<
  (existingMetadata: ServiceFeeAssessmentMetadata) => {
    metadata: ServiceFeeAssessmentMetadata;
    effectiveGrossMinor: number;
  }
> {
  let invoiceLinesById = new Map<string, Stripe.InvoiceLineItem>();
  if (params.stripe?.invoices) {
    try {
      const invoiceLines = await listInvoiceLines(params.invoiceId, params.stripe);
      invoiceLinesById = new Map(invoiceLines.items.map(line => [line.id, line]));
    } catch (error) {
      capturePreSettlementCreditNoteError(params, error);
    }
  }

  const parseCreditNoteAmount = (
    note: ServiceFeeCreditNoteObservation,
    value: unknown
  ): { present: boolean; valid: boolean; value: number } => {
    if (value === undefined || value === null) {
      return { present: false, valid: true, value: 0 };
    }
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
      return { present: true, valid: true, value };
    }
    capturePreSettlementCreditNoteError(
      { ...params, creditNote: note },
      new Error('Invalid pre-settlement credit-note amount')
    );
    const normalized =
      typeof value === 'number' && Number.isFinite(value) && value > 0
        ? Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(value))
        : 0;
    return { present: true, valid: false, value: normalized };
  };

  const preparedLines = new Map<string, PreparedCreditNoteLines>();
  const getPreparedLines = (note: ServiceFeeCreditNoteObservation): PreparedCreditNoteLines => {
    const prepared = preparedLines.get(note.id);
    if (!prepared) {
      throw new Error(`pre-settlement credit note ${note.id} was not prepared`);
    }
    return prepared;
  };
  const prepareLines = async (
    note: ServiceFeeCreditNoteObservation
  ): Promise<PreparedCreditNoteLines> => {
    const cached = preparedLines.get(note.id);
    if (cached) return cached;
    let lines: { items: Stripe.CreditNoteLineItem[]; complete: boolean };
    let failed = false;
    try {
      lines = await listCreditNoteLines(note, params.stripe);
    } catch (error) {
      capturePreSettlementCreditNoteError({ ...params, creditNote: note }, error);
      failed = true;
      lines = { items: note.lines?.data ?? [], complete: false };
    }
    const prepared = { ...lines, failed };
    preparedLines.set(note.id, prepared);
    return prepared;
  };

  const classifyNote = (
    note: ServiceFeeCreditNoteObservation,
    lines: PreparedCreditNoteLines,
    previous?: ServiceFeePreSettlementCreditNoteRefund
  ): ServiceFeePreSettlementCreditNoteRefund => {
    if (lines.failed && previous) {
      return previous;
    }

    let lineGrossMinor = 0;
    let productMinor = 0;
    let feeMinor = 0;
    let unknownLine = false;
    let invalidAmount = false;
    for (const line of lines.items) {
      const parsedAmount = parseCreditNoteAmount(note, line.amount);
      if (!parsedAmount.valid) invalidAmount = true;
      const amount = parsedAmount.value;
      lineGrossMinor += amount;
      const classified = classifyCreditNoteLine(line, params.assessment, invoiceLinesById);
      if (classified === 'fee') {
        feeMinor += amount;
      } else if (classified === 'product') {
        productMinor += amount;
      } else if (classified === 'unknown') {
        unknownLine = true;
      }
    }

    const parsedNoteAmount = parseCreditNoteAmount(note, note.amount);
    if (!parsedNoteAmount.valid) invalidAmount = true;
    const grossMinor = parsedNoteAmount.present ? parsedNoteAmount.value : lineGrossMinor;
    const complete = lines.complete && !unknownLine && !invalidAmount;
    const chargeRefundedMinor = creditNoteChargeRefundedMinor(note, grossMinor);

    if (!complete && previous) {
      if (previous.complete) return previous;
      const mergedGrossMinor = Math.max(previous.grossMinor, grossMinor);
      return withChargeRefundedMinor(
        {
          grossMinor: mergedGrossMinor,
          productMinor: Math.max(previous.productMinor, productMinor),
          feeMinor: Math.max(previous.feeMinor, feeMinor),
          complete: false,
        },
        Math.min(mergedGrossMinor, Math.max(previous.chargeRefundedMinor ?? 0, chargeRefundedMinor))
      );
    }

    return withChargeRefundedMinor(
      {
        grossMinor,
        productMinor,
        feeMinor,
        complete,
      },
      Math.min(grossMinor, Math.max(previous?.chargeRefundedMinor ?? 0, chargeRefundedMinor))
    );
  };

  const creditNotes = params.stripe?.creditNotes;
  let usedAuthoritativeList = false;
  let authoritativeNotes: ServiceFeeCreditNoteObservation[] | null = null;
  let authoritativeCurrent: ServiceFeeCreditNoteObservation | undefined;
  if (creditNotes) {
    try {
      const allNotes = await listAllPages(startingAfter =>
        creditNotes.list({
          invoice: params.invoiceId,
          limit: PAGE_SIZE,
          ...(startingAfter ? { starting_after: startingAfter } : {}),
        })
      );
      authoritativeCurrent = allNotes.find(note => note.id === params.creditNote.id);
      const effectiveCurrent = authoritativeCurrent ?? params.creditNote;
      for (const note of allNotes) {
        if (note.id === params.creditNote.id) continue;
        if (note.status === 'void') continue;
        if (!isSafePreSettlementCreditNoteId(note.id)) continue;
        await prepareLines(note);
      }
      if (
        effectiveCurrent.status !== 'void' &&
        isSafePreSettlementCreditNoteId(effectiveCurrent.id)
      ) {
        await prepareLines(effectiveCurrent);
      }
      authoritativeNotes = allNotes;
      usedAuthoritativeList = true;
    } catch (error) {
      capturePreSettlementCreditNoteError(params, error);
    }
  }

  if (!usedAuthoritativeList) {
    if (
      params.creditNote.status !== 'void' &&
      isSafePreSettlementCreditNoteId(params.creditNote.id)
    ) {
      await prepareLines(params.creditNote);
    }
  }

  return (existingMetadata: ServiceFeeAssessmentMetadata) => {
    const baseMetadata = buildPreSettlementBaseMetadata(params.assessment, existingMetadata);
    const previousLedger =
      baseMetadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CREDIT_NOTE_REFUNDS] ?? {};
    let ledger: Record<string, ServiceFeePreSettlementCreditNoteRefund> = { ...previousLedger };

    if (usedAuthoritativeList && authoritativeNotes) {
      const nextLedger: Record<string, ServiceFeePreSettlementCreditNoteRefund> = {};
      const snapshotIds = new Set(authoritativeNotes.map(note => note.id));
      for (const [id, entry] of Object.entries(previousLedger)) {
        if (snapshotIds.has(id) || id === params.creditNote.id) continue;
        if (!isSafePreSettlementCreditNoteId(id)) continue;
        setCreditNoteLedgerEntry(nextLedger, id, entry);
      }
      for (const note of authoritativeNotes) {
        if (note.id === params.creditNote.id) continue;
        if (note.status === 'void') continue;
        if (!isSafePreSettlementCreditNoteId(note.id)) continue;
        setCreditNoteLedgerEntry(
          nextLedger,
          note.id,
          classifyNote(
            note,
            getPreparedLines(note),
            getCreditNoteLedgerEntry(previousLedger, note.id)
          )
        );
      }
      const effectiveCurrent = authoritativeCurrent ?? params.creditNote;
      if (effectiveCurrent.status === 'void') {
        deleteCreditNoteLedgerEntry(nextLedger, params.creditNote.id);
      } else if (isSafePreSettlementCreditNoteId(effectiveCurrent.id)) {
        setCreditNoteLedgerEntry(
          nextLedger,
          effectiveCurrent.id,
          classifyNote(
            effectiveCurrent,
            getPreparedLines(effectiveCurrent),
            getCreditNoteLedgerEntry(previousLedger, effectiveCurrent.id)
          )
        );
      }
      ledger = nextLedger;
    } else if (params.creditNote.status === 'void') {
      deleteCreditNoteLedgerEntry(ledger, params.creditNote.id);
    } else if (isSafePreSettlementCreditNoteId(params.creditNote.id)) {
      setCreditNoteLedgerEntry(
        ledger,
        params.creditNote.id,
        classifyNote(
          params.creditNote,
          getPreparedLines(params.creditNote),
          getCreditNoteLedgerEntry(previousLedger, params.creditNote.id)
        )
      );
    }

    const metadata = sanitizeServiceFeeAssessmentMetadata({
      ...baseMetadata,
      [SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CREDIT_NOTE_REFUNDS]: ledger,
    });
    return {
      metadata,
      effectiveGrossMinor: preSettlementEffectiveGrossMinor(metadata),
    };
  };
}

async function collectCreditNoteAllocations(params: {
  assessment: ServiceFeeAssessmentRecord;
  invoiceId: string | null;
  stripe?: ServiceFeeRefundStripeClient;
  currentCreditNote?: ServiceFeeCreditNoteObservation;
}): Promise<{
  allocation: ServiceFeeRefundAllocation;
  complete: boolean;
  voidedCreditNoteIds: ReadonlySet<string>;
}> {
  if (!params.invoiceId) {
    return {
      allocation: { productMinor: 0, feeMinor: 0 },
      complete: false,
      voidedCreditNoteIds: new Set(),
    };
  }

  const { invoiceId, stripe } = params;
  const creditNotesPromise = listInvoiceCreditNotes(invoiceId, stripe, params.currentCreditNote);
  const currentActive =
    params.currentCreditNote !== undefined && params.currentCreditNote.status !== 'void';
  const invoiceLinesPromise = currentActive ? listInvoiceLines(invoiceId, stripe) : undefined;
  invoiceLinesPromise?.catch(() => {});

  const creditNotes = await creditNotesPromise;
  const voidedCreditNoteIds = new Set(
    creditNotes.items
      .filter(creditNote => creditNote.status === 'void')
      .map(creditNote => creditNote.id)
  );

  const activeCreditNotes = creditNotes.items.filter(creditNote => creditNote.status !== 'void');
  if (activeCreditNotes.length === 0) {
    if (!invoiceLinesPromise) {
      return {
        allocation: { productMinor: 0, feeMinor: 0 },
        complete: creditNotes.complete && Boolean(stripe?.invoices),
        voidedCreditNoteIds,
      };
    }
    const invoiceLines = await invoiceLinesPromise;
    return {
      allocation: { productMinor: 0, feeMinor: 0 },
      complete: creditNotes.complete && invoiceLines.complete,
      voidedCreditNoteIds,
    };
  }

  const invoiceLinesRequest = invoiceLinesPromise ?? listInvoiceLines(invoiceId, stripe);
  const [invoiceLines, ...creditNoteLines] = await Promise.all([
    invoiceLinesRequest,
    ...activeCreditNotes.map(creditNote => listCreditNoteLines(creditNote, stripe)),
  ]);
  const invoiceLinesById = new Map(invoiceLines.items.map(line => [line.id, line]));

  let productMinor = 0;
  let feeMinor = 0;
  let complete = creditNotes.complete && invoiceLines.complete;

  for (const lines of creditNoteLines) {
    if (!lines.complete) complete = false;
    for (const line of lines.items) {
      const classified = classifyCreditNoteLine(line, params.assessment, invoiceLinesById);
      if (classified === 'fee') {
        feeMinor += Math.max(0, line.amount);
        continue;
      }
      if (classified === 'product') {
        productMinor += Math.max(0, line.amount);
        continue;
      }
      if (classified === 'ignored') continue;
      complete = false;
    }
  }

  return { allocation: { productMinor, feeMinor }, complete, voidedCreditNoteIds };
}

async function listInvoiceCreditNotes(
  invoiceId: string,
  stripe: ServiceFeeRefundStripeClient | undefined,
  current?: ServiceFeeCreditNoteObservation
): Promise<{ items: ServiceFeeCreditNoteObservation[]; complete: boolean }> {
  const creditNotes = stripe?.creditNotes;
  if (!creditNotes) {
    return {
      items: current ? [current] : [],
      complete: Boolean(current && current.lines && !current.lines.has_more),
    };
  }

  const items = await listAllPages(startingAfter =>
    creditNotes.list({
      invoice: invoiceId,
      limit: PAGE_SIZE,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    })
  );
  return { items, complete: true };
}

async function listCreditNoteLines(
  creditNote: ServiceFeeCreditNoteObservation,
  stripe: ServiceFeeRefundStripeClient | undefined
): Promise<{ items: Stripe.CreditNoteLineItem[]; complete: boolean }> {
  if (creditNote.lines && !creditNote.lines.has_more) {
    return { items: creditNote.lines.data, complete: true };
  }
  const creditNotes = stripe?.creditNotes;
  if (!creditNotes) {
    return { items: creditNote.lines?.data ?? [], complete: false };
  }
  const items = await listAllPages(startingAfter =>
    creditNotes.listLineItems(creditNote.id, {
      limit: PAGE_SIZE,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    })
  );
  return { items, complete: true };
}

async function listInvoiceLines(
  invoiceId: string,
  stripe: ServiceFeeRefundStripeClient | undefined
): Promise<{ items: Stripe.InvoiceLineItem[]; complete: boolean }> {
  const invoices = stripe?.invoices;
  if (!invoices) {
    return { items: [], complete: false };
  }
  const items = await listAllPages(startingAfter =>
    invoices.listLineItems(invoiceId, {
      limit: PAGE_SIZE,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    })
  );
  return { items, complete: true };
}

function classifyCreditNoteLine(
  line: Stripe.CreditNoteLineItem,
  assessment: ServiceFeeAssessmentRecord,
  invoiceLinesById: Map<string, Stripe.InvoiceLineItem>
): 'fee' | 'product' | 'ignored' | 'unknown' {
  if (line.type !== 'invoice_line_item' || !line.invoice_line_item) {
    return line.amount === 0 ? 'ignored' : 'unknown';
  }
  if (line.invoice_line_item === assessment.stripeInvoiceFeeLineItemId) {
    return 'fee';
  }

  const invoiceLine = invoiceLinesById.get(line.invoice_line_item);
  if (!invoiceLine) {
    return assessment.stripeInvoiceFeeLineItemId ? 'product' : 'unknown';
  }
  if (
    isServiceFeeInvoiceLine(invoiceLine) ||
    (assessment.stripeInvoiceFeeItemId !== null &&
      getInvoiceLineInvoiceItemId(invoiceLine) === assessment.stripeInvoiceFeeItemId)
  ) {
    return 'fee';
  }
  if (isSeatInvoiceLine(invoiceLine) || isKiloClawInvoiceLine(invoiceLine)) return 'ignored';
  return 'product';
}

async function listAllPages<T extends { id: string }>(
  listPage: (startingAfter: string | undefined) => Promise<ServiceFeeRefundPage<T>>
): Promise<T[]> {
  const rows: T[] = [];
  let startingAfter: string | undefined;

  for (;;) {
    const page = await listPage(startingAfter);
    rows.push(...page.data);
    if (!page.has_more) return rows;
    const cursor = page.data.at(-1)?.id;
    if (!cursor) {
      throw new Error('stripe page is marked has_more without a cursor');
    }
    startingAfter = cursor;
  }
}

function ignoredResult(
  assessment: ServiceFeeAssessmentRecord | null,
  refundedGrossMinor: number
): ServiceFeeRefundObservationResult {
  return {
    status: 'ignored',
    assessment,
    refundedGrossMinor,
    refundedProductMinor: assessment?.refundedProductMinor ?? 0,
    refundedFeeMinor: assessment?.refundedFeeMinor ?? 0,
    createdStripeRefund: false,
  };
}

function nonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toIsoTimestamp(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return 'invalid_timestamp';
  return date.toISOString();
}
