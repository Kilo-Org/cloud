import 'server-only';

import type { StripeServiceFeeOutcome } from '@kilocode/db/schema';
import { calculateServiceFeeMinor } from '@kilocode/web-shared/lib/service-fees/calculation';
import {
  SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
  SERVICE_FEE_ASSESSMENT_METADATA_KEYS,
  SERVICE_FEE_VERSION,
  type ServiceFeeAssessmentMetadata,
  type ServiceFeePreSettlementCreditNoteRefund,
} from '@kilocode/web-shared/lib/service-fees/constants';
import type { OrganizationServiceFeeExemptionRecord } from '@kilocode/web-shared/lib/service-fees/organization-exemptions';
import {
  getServiceFeeOwner,
  isSupportedServiceFeeCurrency,
  type PrepareAssessmentInput,
  type ServiceFeeFlow,
  type ServiceFeeOutcome,
} from '@kilocode/web-shared/lib/service-fees/types';
import {
  ISO_CURRENCY_PATTERN,
  assertNonNegativeSafeInteger,
  isServiceFeeFailureCode,
  toIsoTimestamp,
} from '@kilocode/web-shared/lib/service-fees/values';

export type { ServiceFeeAssessmentMetadata };

export const SERVICE_FEE_TERMINAL_OMITTED_OUTCOMES = [
  'exempt',
  'pre_activation',
  'zero_rounded',
  'unsupported_currency',
] as const satisfies readonly StripeServiceFeeOutcome[];

export type ServiceFeeTerminalOmittedOutcome =
  (typeof SERVICE_FEE_TERMINAL_OMITTED_OUTCOMES)[number];

export type ServiceFeeAssessmentConflictReason =
  | 'owner'
  | 'flow'
  | 'currency'
  | 'eligible_subtotal'
  | 'expected_fee'
  | 'stripe_id'
  | 'illegal_transition'
  | 'pending_settlement'
  | 'non_monotonic_refund'
  | 'refund_exceeds_settled'
  | 'dispute_exceeds_settled'
  | 'invalid_failure_code'
  | 'invalid_amount';

export class ServiceFeeAssessmentWriteConflictError extends Error {
  readonly name = 'ServiceFeeAssessmentWriteConflictError';

  constructor(readonly assessmentKey: string) {
    super(`service fee assessment ${assessmentKey} was updated concurrently`);
  }
}

export class ServiceFeeAssessmentConflictError extends Error {
  readonly name = 'ServiceFeeAssessmentConflictError';

  constructor(
    readonly assessmentKey: string,
    readonly reason: ServiceFeeAssessmentConflictReason,
    readonly field: string,
    readonly existing: unknown,
    readonly incoming: unknown,
    message?: string
  ) {
    super(message ?? `service fee assessment ${assessmentKey} conflict on ${field} (${reason})`);
  }
}

export type ServiceFeeStripeIds = {
  stripeCustomerId?: string | null;
  stripeCheckoutSessionId?: string | null;
  stripeInvoiceId?: string | null;
  stripePaymentIntentId?: string | null;
  stripeChargeId?: string | null;
  stripeFeePriceId?: string | null;
  stripeCheckoutFeeLineItemId?: string | null;
  stripeInvoiceFeeItemId?: string | null;
  stripeInvoiceFeeLineItemId?: string | null;
};

const STRIPE_ID_FIELDS = [
  'stripeCustomerId',
  'stripeCheckoutSessionId',
  'stripeInvoiceId',
  'stripePaymentIntentId',
  'stripeChargeId',
  'stripeFeePriceId',
  'stripeCheckoutFeeLineItemId',
  'stripeInvoiceFeeItemId',
  'stripeInvoiceFeeLineItemId',
] as const satisfies readonly (keyof ServiceFeeStripeIds)[];

export type ServiceFeeAssessmentRecord = {
  assessmentKey: string;
  version: string;
  flow: ServiceFeeFlow;
  outcome: ServiceFeeOutcome;
  currency: string;
  kiloUserId: string | null;
  organizationId: string | null;
  stripeCustomerId: string | null;
  stripeCheckoutSessionId: string | null;
  stripeInvoiceId: string | null;
  stripePaymentIntentId: string | null;
  stripeChargeId: string | null;
  stripeFeePriceId: string | null;
  stripeCheckoutFeeLineItemId: string | null;
  stripeInvoiceFeeItemId: string | null;
  stripeInvoiceFeeLineItemId: string | null;
  eligibilityCreatedAt: string;
  eligibleSubtotalMinor: number;
  expectedFeeMinor: number;
  chargedFeeMinor: number;
  grossPaidMinor: number;
  settledProductMinor: number;
  settledAt: string | null;
  refundedProductMinor: number;
  refundedFeeMinor: number;
  refundedGrossMinor: number;
  disputedFeeMinor: number;
  exemptionId: string | null;
  failureCode: string | null;
  metadata: ServiceFeeAssessmentMetadata;
  createdAt: string;
  updatedAt: string;
};

/**
 * Drizzle-compatible transaction wrapper. `db.transaction` and an already-open
 * `tx` (whose `transaction` simply invokes the callback) both satisfy this.
 */
export type ServiceFeeAssessmentExecutor = {
  transaction: <T>(fn: (tx: ServiceFeeAssessmentExecutor) => Promise<T>) => Promise<T>;
};

export type ServiceFeeAssessmentUpdateOptions = {
  expectedMetadata?: ServiceFeeAssessmentMetadata;
  expectedRefunds?: Pick<
    ServiceFeeAssessmentRecord,
    'refundedProductMinor' | 'refundedFeeMinor' | 'refundedGrossMinor'
  >;
  expectedSettledAt?: string | null;
};

export type ServiceFeeAssessmentStore = {
  transact<T>(fn: (store: ServiceFeeAssessmentStore) => Promise<T>): Promise<T>;
  findByAssessmentKey(assessmentKey: string): Promise<ServiceFeeAssessmentRecord | null>;
  insert(record: ServiceFeeAssessmentRecord): Promise<ServiceFeeAssessmentRecord>;
  update(
    assessmentKey: string,
    patch: Partial<ServiceFeeAssessmentRecord>,
    options?: ServiceFeeAssessmentUpdateOptions
  ): Promise<ServiceFeeAssessmentRecord>;
};

export type EffectiveExemptionLookup = (
  organizationId: string,
  at: Date
) => Promise<Pick<OrganizationServiceFeeExemptionRecord, 'id' | 'isExempt'> | null>;

export type PreparedServiceFeeDecision = {
  assessmentKey: string;
  version: typeof SERVICE_FEE_VERSION;
  flow: ServiceFeeFlow;
  outcome: Exclude<ServiceFeeOutcome, 'charged' | 'missed'>;
  currency: string;
  kiloUserId: string | null;
  organizationId: string | null;
  stripeCustomerId: string | null;
  eligibilityCreatedAt: string;
  eligibleSubtotalMinor: number;
  expectedFeeMinor: number;
  chargedFeeMinor: 0;
  exemptionId: string | null;
  failureCode: null;
  metadata: ServiceFeeAssessmentMetadata;
};

function assertNonEmptyAssessmentKey(assessmentKey: string): void {
  if (typeof assessmentKey !== 'string' || assessmentKey.trim().length === 0) {
    throw new Error('assessmentKey must be a nonempty string');
  }
}

const PRE_SETTLEMENT_CREDIT_NOTE_ID_PATTERN = /^[A-Za-z0-9_]{1,255}$/;
const MAX_PRE_SETTLEMENT_CREDIT_NOTE_ENTRIES = 100;
const RESERVED_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function sanitizePreSettlementCreditNoteRefund(
  raw: unknown
): ServiceFeePreSettlementCreditNoteRefund | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    !isNonNegativeSafeInteger(record.grossMinor) ||
    !isNonNegativeSafeInteger(record.productMinor) ||
    !isNonNegativeSafeInteger(record.feeMinor) ||
    typeof record.complete !== 'boolean' ||
    (record.chargeRefundedMinor !== undefined &&
      !isNonNegativeSafeInteger(record.chargeRefundedMinor))
  ) {
    return null;
  }
  return {
    grossMinor: record.grossMinor,
    productMinor: record.productMinor,
    feeMinor: record.feeMinor,
    complete: record.complete,
    ...(record.chargeRefundedMinor !== undefined
      ? { chargeRefundedMinor: record.chargeRefundedMinor }
      : {}),
  };
}

export function isSafePreSettlementCreditNoteId(id: string): boolean {
  return PRE_SETTLEMENT_CREDIT_NOTE_ID_PATTERN.test(id) && !RESERVED_OBJECT_KEYS.has(id);
}

function setOwnCreditNoteRefund(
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

function sanitizePreSettlementCreditNoteRefunds(
  raw: unknown
): Record<string, ServiceFeePreSettlementCreditNoteRefund> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const sanitized: Record<string, ServiceFeePreSettlementCreditNoteRefund> = {};
  let count = 0;
  for (const [id, value] of Object.entries(raw)) {
    if (!isSafePreSettlementCreditNoteId(id)) continue;
    const entry = sanitizePreSettlementCreditNoteRefund(value);
    if (!entry) continue;
    setOwnCreditNoteRefund(sanitized, id, entry);
    count += 1;
    if (count >= MAX_PRE_SETTLEMENT_CREDIT_NOTE_ENTRIES) break;
  }
  return sanitized;
}

export function sanitizeServiceFeeAssessmentMetadata(
  metadata: Record<string, unknown> | ServiceFeeAssessmentMetadata | null | undefined
): ServiceFeeAssessmentMetadata {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return {};
  }

  const sanitized: ServiceFeeAssessmentMetadata = {};
  if (metadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.RATE_DEVIATION] === true) {
    sanitized.service_fee_rate_deviation = true;
  }
  if (metadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.REFUND_ALLOCATION_UNRESOLVED] === true) {
    sanitized.refund_allocation_unresolved = true;
  }
  const chargeGross =
    metadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CHARGE_REFUNDED_GROSS];
  if (isNonNegativeSafeInteger(chargeGross)) {
    sanitized.pre_settlement_charge_refunded_gross_minor = chargeGross;
  }
  const creditNoteRefunds = sanitizePreSettlementCreditNoteRefunds(
    metadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CREDIT_NOTE_REFUNDS]
  );
  if (creditNoteRefunds !== undefined) {
    sanitized.pre_settlement_credit_note_refunds = creditNoteRefunds;
  }
  return sanitized;
}

export type ServiceFeePreSettlementRefundSummary = {
  hasPreSettlementSources: boolean;
  effectiveGrossMinor: number;
  knownProductMinor: number;
  knownFeeMinor: number;
  unresolvedGrossMinor: number;
};

export function summarizeServiceFeePreSettlementRefunds(
  assessment: Pick<
    ServiceFeeAssessmentRecord,
    'metadata' | 'refundedGrossMinor' | 'refundedProductMinor' | 'refundedFeeMinor'
  >
): ServiceFeePreSettlementRefundSummary {
  const chargeGross =
    assessment.metadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CHARGE_REFUNDED_GROSS];
  const creditNotes =
    assessment.metadata[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.PRE_SETTLEMENT_CREDIT_NOTE_REFUNDS];
  const hasPreSettlementSources = chargeGross !== undefined || creditNotes !== undefined;
  if (!hasPreSettlementSources) {
    const gross = Math.max(0, assessment.refundedGrossMinor);
    const product = Math.max(0, assessment.refundedProductMinor);
    const fee = Math.max(0, assessment.refundedFeeMinor);
    return {
      hasPreSettlementSources: false,
      effectiveGrossMinor: gross,
      knownProductMinor: product,
      knownFeeMinor: fee,
      unresolvedGrossMinor: Math.max(0, gross - Math.min(gross, product + fee)),
    };
  }

  let ledgerGrossMinor = 0;
  let ledgerProductMinor = 0;
  let ledgerFeeMinor = 0;
  let ledgerChargeRefundedMinor = 0;
  for (const entry of Object.values(creditNotes ?? {})) {
    ledgerGrossMinor += entry.grossMinor;
    ledgerProductMinor += entry.productMinor;
    ledgerFeeMinor += entry.feeMinor;
    ledgerChargeRefundedMinor += Math.min(
      entry.grossMinor,
      Math.max(0, entry.chargeRefundedMinor ?? 0)
    );
  }
  const chargeGrossMinor = chargeGross ?? 0;
  const ledgerNonChargeGrossMinor = Math.max(0, ledgerGrossMinor - ledgerChargeRefundedMinor);
  const computedGrossMinor =
    Math.max(chargeGrossMinor, ledgerChargeRefundedMinor) + ledgerNonChargeGrossMinor;
  const effectiveGrossMinor = Math.max(
    Math.max(0, assessment.refundedGrossMinor),
    computedGrossMinor
  );
  const knownProductMinor = Math.max(assessment.refundedProductMinor, ledgerProductMinor);
  const knownFeeMinor = Math.max(assessment.refundedFeeMinor, ledgerFeeMinor);
  const knownAllocationMinor = Math.min(effectiveGrossMinor, knownProductMinor + knownFeeMinor);
  return {
    hasPreSettlementSources: true,
    effectiveGrossMinor,
    knownProductMinor,
    knownFeeMinor,
    unresolvedGrossMinor: Math.max(0, effectiveGrossMinor - knownAllocationMinor),
  };
}

export function assertServiceFeeFailureCode(failureCode: string, assessmentKey = ''): string {
  const trimmed = failureCode.trim();
  if (!isServiceFeeFailureCode(trimmed)) {
    throw new ServiceFeeAssessmentConflictError(
      assessmentKey,
      'invalid_failure_code',
      'failureCode',
      null,
      failureCode,
      'failure_code must be a stable nonempty internal code'
    );
  }
  return trimmed;
}

export function isServiceFeeTerminalOmittedOutcome(
  outcome: ServiceFeeOutcome
): outcome is ServiceFeeTerminalOmittedOutcome {
  return (SERVICE_FEE_TERMINAL_OMITTED_OUTCOMES as readonly string[]).includes(outcome);
}

export function canTransitionServiceFeeOutcome(
  from: ServiceFeeOutcome,
  to: ServiceFeeOutcome
): boolean {
  if (from === to) return true;
  if (from === 'pending') {
    return to === 'charged' || to === 'missed' || isServiceFeeTerminalOmittedOutcome(to);
  }
  return false;
}

function assertLegalOutcomeTransition(
  assessmentKey: string,
  from: ServiceFeeOutcome,
  to: ServiceFeeOutcome
): void {
  if (canTransitionServiceFeeOutcome(from, to)) return;
  throw new ServiceFeeAssessmentConflictError(
    assessmentKey,
    'illegal_transition',
    'outcome',
    from,
    to,
    `service fee assessment ${assessmentKey} cannot transition from ${from} to ${to}`
  );
}

function conflict(
  assessmentKey: string,
  reason: ServiceFeeAssessmentConflictReason,
  field: string,
  existing: unknown,
  incoming: unknown
): never {
  throw new ServiceFeeAssessmentConflictError(assessmentKey, reason, field, existing, incoming);
}

function normalizeCurrency(currency: string): string {
  return currency.trim().toLowerCase();
}

function enrichNullableString(
  assessmentKey: string,
  field: string,
  reason: ServiceFeeAssessmentConflictReason,
  existing: string | null,
  incoming: string | null | undefined
): string | null {
  if (incoming === undefined || incoming === null || incoming === '') {
    return existing;
  }
  if (existing === null || existing === '') {
    return incoming;
  }
  if (existing === incoming) {
    return existing;
  }
  conflict(assessmentKey, reason, field, existing, incoming);
}

function mergeStripeIds(
  assessmentKey: string,
  existing: ServiceFeeAssessmentRecord,
  incoming: ServiceFeeStripeIds | undefined
): Pick<ServiceFeeAssessmentRecord, (typeof STRIPE_ID_FIELDS)[number]> {
  const merged = {
    stripeCustomerId: existing.stripeCustomerId,
    stripeCheckoutSessionId: existing.stripeCheckoutSessionId,
    stripeInvoiceId: existing.stripeInvoiceId,
    stripePaymentIntentId: existing.stripePaymentIntentId,
    stripeChargeId: existing.stripeChargeId,
    stripeFeePriceId: existing.stripeFeePriceId,
    stripeCheckoutFeeLineItemId: existing.stripeCheckoutFeeLineItemId,
    stripeInvoiceFeeItemId: existing.stripeInvoiceFeeItemId,
    stripeInvoiceFeeLineItemId: existing.stripeInvoiceFeeLineItemId,
  };

  if (!incoming) return merged;

  for (const field of STRIPE_ID_FIELDS) {
    merged[field] = enrichNullableString(
      assessmentKey,
      field,
      'stripe_id',
      existing[field],
      incoming[field]
    );
  }
  return merged;
}

function requireAssessment(
  assessmentKey: string,
  record: ServiceFeeAssessmentRecord | null
): ServiceFeeAssessmentRecord {
  if (!record) {
    throw new Error(`service fee assessment ${assessmentKey} was not found`);
  }
  return record;
}

export async function prepareServiceFeeAssessmentDecision(
  input: PrepareAssessmentInput,
  deps: { findEffectiveExemption?: EffectiveExemptionLookup } = {}
): Promise<PreparedServiceFeeDecision> {
  assertNonEmptyAssessmentKey(input.assessmentKey);
  assertNonNegativeSafeInteger(input.eligibleSubtotalMinor, 'eligibleSubtotalMinor');
  if (Number.isNaN(input.eligibilityCreatedAt.getTime())) {
    throw new Error('eligibilityCreatedAt is invalid');
  }

  const owner = getServiceFeeOwner(input.flow, input);
  const currency = normalizeCurrency(input.currency);
  const eligibilityCreatedAt = toIsoTimestamp(input.eligibilityCreatedAt);
  const createdUnixSeconds = Math.floor(input.eligibilityCreatedAt.getTime() / 1000);
  const stripeCustomerId = input.stripeCustomerId?.trim() ? input.stripeCustomerId.trim() : null;
  const kiloUserId = owner.kind === 'personal' ? owner.kiloUserId : (owner.kiloUserId ?? null);
  const organizationId = owner.kind === 'organization' ? owner.organizationId : null;

  if (!ISO_CURRENCY_PATTERN.test(currency) || !isSupportedServiceFeeCurrency(currency)) {
    return {
      assessmentKey: input.assessmentKey,
      version: SERVICE_FEE_VERSION,
      flow: input.flow,
      outcome: 'unsupported_currency',
      currency,
      kiloUserId,
      organizationId,
      stripeCustomerId,
      eligibilityCreatedAt,
      eligibleSubtotalMinor: 0,
      expectedFeeMinor: 0,
      chargedFeeMinor: 0,
      exemptionId: null,
      failureCode: null,
      metadata: {},
    };
  }

  let outcome: PreparedServiceFeeDecision['outcome'] = 'pending';
  let exemptionId: string | null = null;

  if (createdUnixSeconds < SERVICE_FEE_ACTIVATION_UNIX_SECONDS) {
    outcome = 'pre_activation';
  } else if (owner.kind === 'organization') {
    const exemption = deps.findEffectiveExemption
      ? await deps.findEffectiveExemption(owner.organizationId, input.eligibilityCreatedAt)
      : null;
    if (exemption?.isExempt) {
      outcome = 'exempt';
      exemptionId = exemption.id;
    }
  }

  const expectedFeeMinor = calculateServiceFeeMinor(input.eligibleSubtotalMinor);
  if (outcome === 'pending' && expectedFeeMinor === 0) {
    outcome = 'zero_rounded';
  }

  return {
    assessmentKey: input.assessmentKey,
    version: SERVICE_FEE_VERSION,
    flow: input.flow,
    outcome,
    currency,
    kiloUserId,
    organizationId,
    stripeCustomerId,
    eligibilityCreatedAt,
    eligibleSubtotalMinor: input.eligibleSubtotalMinor,
    expectedFeeMinor,
    chargedFeeMinor: 0,
    exemptionId,
    failureCode: null,
    metadata: {},
  };
}

function assertImmutableFacts(
  existing: ServiceFeeAssessmentRecord,
  incoming: {
    flow: ServiceFeeFlow;
    currency: string;
    organizationId: string | null;
    eligibleSubtotalMinor: number;
    expectedFeeMinor: number;
  }
): void {
  if (existing.flow !== incoming.flow) {
    conflict(existing.assessmentKey, 'flow', 'flow', existing.flow, incoming.flow);
  }
  if (existing.currency !== incoming.currency) {
    conflict(existing.assessmentKey, 'currency', 'currency', existing.currency, incoming.currency);
  }
  if (existing.organizationId !== incoming.organizationId) {
    conflict(
      existing.assessmentKey,
      'owner',
      'organizationId',
      existing.organizationId,
      incoming.organizationId
    );
  }
  if (existing.eligibleSubtotalMinor !== incoming.eligibleSubtotalMinor) {
    conflict(
      existing.assessmentKey,
      'eligible_subtotal',
      'eligibleSubtotalMinor',
      existing.eligibleSubtotalMinor,
      incoming.eligibleSubtotalMinor
    );
  }
  if (existing.expectedFeeMinor !== incoming.expectedFeeMinor) {
    conflict(
      existing.assessmentKey,
      'expected_fee',
      'expectedFeeMinor',
      existing.expectedFeeMinor,
      incoming.expectedFeeMinor
    );
  }
}

function buildNewAssessmentRecord(params: {
  decision: PreparedServiceFeeDecision;
  stripeIds?: ServiceFeeStripeIds;
  now: Date;
}): ServiceFeeAssessmentRecord {
  const nowIso = toIsoTimestamp(params.now);
  const stripeIds = params.stripeIds ?? {};
  return {
    assessmentKey: params.decision.assessmentKey,
    version: params.decision.version,
    flow: params.decision.flow,
    outcome: params.decision.outcome,
    currency: params.decision.currency,
    kiloUserId: params.decision.kiloUserId,
    organizationId: params.decision.organizationId,
    stripeCustomerId: stripeIds.stripeCustomerId ?? params.decision.stripeCustomerId,
    stripeCheckoutSessionId: stripeIds.stripeCheckoutSessionId ?? null,
    stripeInvoiceId: stripeIds.stripeInvoiceId ?? null,
    stripePaymentIntentId: stripeIds.stripePaymentIntentId ?? null,
    stripeChargeId: stripeIds.stripeChargeId ?? null,
    stripeFeePriceId: stripeIds.stripeFeePriceId ?? null,
    stripeCheckoutFeeLineItemId: stripeIds.stripeCheckoutFeeLineItemId ?? null,
    stripeInvoiceFeeItemId: stripeIds.stripeInvoiceFeeItemId ?? null,
    stripeInvoiceFeeLineItemId: stripeIds.stripeInvoiceFeeLineItemId ?? null,
    eligibilityCreatedAt: params.decision.eligibilityCreatedAt,
    eligibleSubtotalMinor: params.decision.eligibleSubtotalMinor,
    expectedFeeMinor: params.decision.expectedFeeMinor,
    chargedFeeMinor: 0,
    grossPaidMinor: 0,
    settledProductMinor: 0,
    settledAt: null,
    refundedProductMinor: 0,
    refundedFeeMinor: 0,
    refundedGrossMinor: 0,
    disputedFeeMinor: 0,
    exemptionId: params.decision.exemptionId,
    failureCode: null,
    metadata: sanitizeServiceFeeAssessmentMetadata(params.decision.metadata),
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

export async function upsertServiceFeeAssessment(params: {
  store: ServiceFeeAssessmentStore;
  decision: PreparedServiceFeeDecision;
  stripeIds?: ServiceFeeStripeIds;
  now?: Date;
}): Promise<ServiceFeeAssessmentRecord> {
  const now = params.now ?? new Date();

  return params.store.transact(async store => {
    const existing = await store.findByAssessmentKey(params.decision.assessmentKey);
    if (!existing) {
      try {
        return await store.insert(
          buildNewAssessmentRecord({
            decision: params.decision,
            stripeIds: params.stripeIds,
            now,
          })
        );
      } catch (error) {
        const raced = await store.findByAssessmentKey(params.decision.assessmentKey);
        if (!raced) throw error;
        return mergePreparedAssessment(store, raced, params.decision, params.stripeIds, now);
      }
    }

    return mergePreparedAssessment(store, existing, params.decision, params.stripeIds, now);
  });
}

async function mergePreparedAssessment(
  store: ServiceFeeAssessmentStore,
  existing: ServiceFeeAssessmentRecord,
  decision: PreparedServiceFeeDecision,
  stripeIds: ServiceFeeStripeIds | undefined,
  now: Date
): Promise<ServiceFeeAssessmentRecord> {
  assertImmutableFacts(existing, decision);

  if (existing.kiloUserId && decision.kiloUserId && existing.kiloUserId !== decision.kiloUserId) {
    conflict(
      existing.assessmentKey,
      'owner',
      'kiloUserId',
      existing.kiloUserId,
      decision.kiloUserId
    );
  }

  if (existing.exemptionId !== decision.exemptionId) {
    conflict(
      existing.assessmentKey,
      'illegal_transition',
      'exemptionId',
      existing.exemptionId,
      decision.exemptionId
    );
  }

  if (existing.outcome !== decision.outcome) {
    assertLegalOutcomeTransition(existing.assessmentKey, existing.outcome, decision.outcome);
  }

  const mergedIds = mergeStripeIds(existing.assessmentKey, existing, {
    ...stripeIds,
    stripeCustomerId: stripeIds?.stripeCustomerId ?? decision.stripeCustomerId,
  });
  const kiloUserId = enrichNullableString(
    existing.assessmentKey,
    'kiloUserId',
    'owner',
    existing.kiloUserId,
    decision.kiloUserId
  );

  return store.update(existing.assessmentKey, {
    ...mergedIds,
    kiloUserId,
    outcome: existing.outcome === 'pending' ? decision.outcome : existing.outcome,
    updatedAt: toIsoTimestamp(now),
  });
}

export async function markServiceFeeAssessmentCharged(params: {
  store: ServiceFeeAssessmentStore;
  assessmentKey: string;
  chargedFeeMinor: number;
  stripeIds?: ServiceFeeStripeIds;
  now?: Date;
}): Promise<ServiceFeeAssessmentRecord> {
  assertNonEmptyAssessmentKey(params.assessmentKey);
  assertNonNegativeSafeInteger(params.chargedFeeMinor, 'chargedFeeMinor');
  const nowIso = toIsoTimestamp(params.now ?? new Date());

  return params.store.transact(async store => {
    const existing = requireAssessment(
      params.assessmentKey,
      await store.findByAssessmentKey(params.assessmentKey)
    );

    if (existing.outcome === 'charged') {
      const attachmentRetryAfterSettlement =
        params.chargedFeeMinor === 0 && existing.settledAt !== null;
      if (existing.chargedFeeMinor !== params.chargedFeeMinor && !attachmentRetryAfterSettlement) {
        conflict(
          existing.assessmentKey,
          'expected_fee',
          'chargedFeeMinor',
          existing.chargedFeeMinor,
          params.chargedFeeMinor
        );
      }
      const mergedIds = mergeStripeIds(existing.assessmentKey, existing, params.stripeIds);
      return store.update(existing.assessmentKey, {
        ...mergedIds,
        updatedAt: nowIso,
      });
    }

    assertLegalOutcomeTransition(existing.assessmentKey, existing.outcome, 'charged');
    if (existing.expectedFeeMinor <= 0) {
      throw new ServiceFeeAssessmentConflictError(
        existing.assessmentKey,
        'invalid_amount',
        'expectedFeeMinor',
        existing.expectedFeeMinor,
        params.chargedFeeMinor,
        `service fee assessment ${existing.assessmentKey} cannot be charged without a positive expected fee`
      );
    }

    const mergedIds = mergeStripeIds(existing.assessmentKey, existing, params.stripeIds);
    return store.update(existing.assessmentKey, {
      ...mergedIds,
      outcome: 'charged',
      chargedFeeMinor: params.chargedFeeMinor,
      failureCode: null,
      updatedAt: nowIso,
    });
  });
}

export async function markServiceFeeAssessmentMissed(params: {
  store: ServiceFeeAssessmentStore;
  assessmentKey: string;
  failureCode: string;
  stripeIds?: ServiceFeeStripeIds;
  now?: Date;
}): Promise<ServiceFeeAssessmentRecord> {
  assertNonEmptyAssessmentKey(params.assessmentKey);
  const failureCode = assertServiceFeeFailureCode(params.failureCode, params.assessmentKey);
  const nowIso = toIsoTimestamp(params.now ?? new Date());

  return params.store.transact(async store => {
    const existing = requireAssessment(
      params.assessmentKey,
      await store.findByAssessmentKey(params.assessmentKey)
    );

    if (existing.outcome === 'missed') {
      const mergedIds = mergeStripeIds(existing.assessmentKey, existing, params.stripeIds);
      return store.update(existing.assessmentKey, {
        ...mergedIds,
        chargedFeeMinor: 0,
        failureCode: existing.failureCode ?? failureCode,
        updatedAt: nowIso,
      });
    }

    assertLegalOutcomeTransition(existing.assessmentKey, existing.outcome, 'missed');
    if (existing.expectedFeeMinor <= 0) {
      throw new ServiceFeeAssessmentConflictError(
        existing.assessmentKey,
        'invalid_amount',
        'expectedFeeMinor',
        existing.expectedFeeMinor,
        0,
        `service fee assessment ${existing.assessmentKey} cannot be missed without a positive expected fee`
      );
    }

    const mergedIds = mergeStripeIds(existing.assessmentKey, existing, params.stripeIds);
    return store.update(existing.assessmentKey, {
      ...mergedIds,
      outcome: 'missed',
      chargedFeeMinor: 0,
      failureCode,
      updatedAt: nowIso,
    });
  });
}

export async function linkServiceFeeAssessmentStripeIds(params: {
  store: ServiceFeeAssessmentStore;
  assessmentKey: string;
  stripeIds: ServiceFeeStripeIds;
  now?: Date;
}): Promise<ServiceFeeAssessmentRecord> {
  assertNonEmptyAssessmentKey(params.assessmentKey);
  const nowIso = toIsoTimestamp(params.now ?? new Date());

  return params.store.transact(async store => {
    const existing = requireAssessment(
      params.assessmentKey,
      await store.findByAssessmentKey(params.assessmentKey)
    );
    const mergedIds = mergeStripeIds(existing.assessmentKey, existing, params.stripeIds);
    return store.update(existing.assessmentKey, {
      ...mergedIds,
      updatedAt: nowIso,
    });
  });
}

export type PendingServiceFeeSettlementTransition =
  | { outcome: 'charged'; chargedFeeMinor: number }
  | { outcome: 'missed'; failureCode: string };

/**
 * Applies a settlement (and optional pending -> charged/missed transition) to
 * an assessment loaded inside the caller's transaction, in one guarded update.
 */
export async function settleLoadedServiceFeeAssessment(params: {
  store: ServiceFeeAssessmentStore;
  assessment: ServiceFeeAssessmentRecord;
  settledAt: Date | string;
  settledProductMinor: number;
  grossPaidMinor: number;
  chargedFeeMinor?: number;
  pendingTransition?: PendingServiceFeeSettlementTransition;
  stripeIds?: ServiceFeeStripeIds;
  now?: Date;
}): Promise<ServiceFeeAssessmentRecord> {
  const existing = requireAssessment(params.assessment.assessmentKey, params.assessment);
  assertNonEmptyAssessmentKey(existing.assessmentKey);
  assertNonNegativeSafeInteger(params.settledProductMinor, 'settledProductMinor');
  assertNonNegativeSafeInteger(params.grossPaidMinor, 'grossPaidMinor');
  if (params.chargedFeeMinor !== undefined) {
    assertNonNegativeSafeInteger(params.chargedFeeMinor, 'chargedFeeMinor');
  }
  const transition = params.pendingTransition;
  if (transition?.outcome === 'charged') {
    assertNonNegativeSafeInteger(transition.chargedFeeMinor, 'chargedFeeMinor');
  }
  const settledAt = toIsoTimestamp(params.settledAt);
  const nowIso = toIsoTimestamp(params.now ?? new Date());

  let outcome = existing.outcome;
  let chargedFeeMinor: number;
  let failureCode = existing.failureCode;

  if (transition) {
    if (existing.outcome !== 'pending') {
      conflict(
        existing.assessmentKey,
        'illegal_transition',
        'outcome',
        existing.outcome,
        transition.outcome
      );
    }
    assertLegalOutcomeTransition(existing.assessmentKey, existing.outcome, transition.outcome);
    if (existing.expectedFeeMinor <= 0) {
      throw new ServiceFeeAssessmentConflictError(
        existing.assessmentKey,
        'invalid_amount',
        'expectedFeeMinor',
        existing.expectedFeeMinor,
        transition.outcome === 'charged' ? transition.chargedFeeMinor : 0,
        `service fee assessment ${existing.assessmentKey} cannot be ${transition.outcome} without a positive expected fee`
      );
    }
    outcome = transition.outcome;
    if (transition.outcome === 'charged') {
      chargedFeeMinor = transition.chargedFeeMinor;
      failureCode = null;
    } else {
      failureCode = assertServiceFeeFailureCode(transition.failureCode, existing.assessmentKey);
      chargedFeeMinor = 0;
    }
  } else {
    if (existing.outcome === 'pending') {
      throw new ServiceFeeAssessmentConflictError(
        existing.assessmentKey,
        'pending_settlement',
        'outcome',
        existing.outcome,
        'settled',
        `service fee assessment ${existing.assessmentKey} cannot settle while pending`
      );
    }
    chargedFeeMinor =
      existing.outcome === 'charged' ? (params.chargedFeeMinor ?? existing.chargedFeeMinor) : 0;
  }

  if (outcome !== 'charged' && (params.chargedFeeMinor ?? 0) > 0) {
    conflict(
      existing.assessmentKey,
      'illegal_transition',
      'chargedFeeMinor',
      existing.chargedFeeMinor,
      params.chargedFeeMinor
    );
  }

  const settledProductMinor = Math.min(params.settledProductMinor, existing.eligibleSubtotalMinor);

  if (outcome === 'charged' && chargedFeeMinor === 0 && settledProductMinor !== 0) {
    throw new ServiceFeeAssessmentConflictError(
      existing.assessmentKey,
      'invalid_amount',
      'chargedFeeMinor',
      existing.chargedFeeMinor,
      chargedFeeMinor,
      `service fee assessment ${existing.assessmentKey} charged fee may be zero only when settled product is zero`
    );
  }

  const mergedIds = mergeStripeIds(existing.assessmentKey, existing, params.stripeIds);
  const stripeIdsChanged = STRIPE_ID_FIELDS.some(field => mergedIds[field] !== existing[field]);

  if (existing.settledAt) {
    if (existing.settledProductMinor !== settledProductMinor) {
      conflict(
        existing.assessmentKey,
        'eligible_subtotal',
        'settledProductMinor',
        existing.settledProductMinor,
        settledProductMinor
      );
    }
    if (existing.grossPaidMinor !== params.grossPaidMinor) {
      conflict(
        existing.assessmentKey,
        'invalid_amount',
        'grossPaidMinor',
        existing.grossPaidMinor,
        params.grossPaidMinor
      );
    }
    if (existing.chargedFeeMinor !== chargedFeeMinor) {
      conflict(
        existing.assessmentKey,
        'expected_fee',
        'chargedFeeMinor',
        existing.chargedFeeMinor,
        chargedFeeMinor
      );
    }
    if (!stripeIdsChanged && !transition) {
      return existing;
    }
    return params.store.update(existing.assessmentKey, {
      ...mergedIds,
      ...(transition ? { outcome, chargedFeeMinor, failureCode } : {}),
      updatedAt: nowIso,
    });
  }

  return params.store.update(existing.assessmentKey, {
    ...mergedIds,
    outcome,
    chargedFeeMinor,
    settledProductMinor,
    grossPaidMinor: params.grossPaidMinor,
    settledAt,
    failureCode,
    updatedAt: nowIso,
  });
}

export async function settleServiceFeeAssessment(params: {
  store: ServiceFeeAssessmentStore;
  assessmentKey: string;
  settledAt: Date | string;
  settledProductMinor: number;
  grossPaidMinor: number;
  chargedFeeMinor?: number;
  stripeIds?: ServiceFeeStripeIds;
  now?: Date;
}): Promise<ServiceFeeAssessmentRecord> {
  assertNonEmptyAssessmentKey(params.assessmentKey);
  assertNonNegativeSafeInteger(params.settledProductMinor, 'settledProductMinor');
  assertNonNegativeSafeInteger(params.grossPaidMinor, 'grossPaidMinor');
  if (params.chargedFeeMinor !== undefined) {
    assertNonNegativeSafeInteger(params.chargedFeeMinor, 'chargedFeeMinor');
  }

  return params.store.transact(async store => {
    const existing = requireAssessment(
      params.assessmentKey,
      await store.findByAssessmentKey(params.assessmentKey)
    );

    return settleLoadedServiceFeeAssessment({
      store,
      assessment: existing,
      settledAt: params.settledAt,
      settledProductMinor: params.settledProductMinor,
      grossPaidMinor: params.grossPaidMinor,
      chargedFeeMinor: params.chargedFeeMinor,
      stripeIds: params.stripeIds,
      now: params.now,
    });
  });
}

export type ServiceFeeAssessmentMetadataUpdate =
  | ServiceFeeAssessmentMetadata
  | ((existing: ServiceFeeAssessmentMetadata) => ServiceFeeAssessmentMetadata);

const MAX_REFUND_OBSERVATION_WRITE_ATTEMPTS = 4;

export async function observeServiceFeeAssessmentRefunds(params: {
  store: ServiceFeeAssessmentStore;
  assessmentKey: string;
  refundedProductMinor: number;
  refundedFeeMinor: number;
  refundedGrossMinor?: number | ((existing: ServiceFeeAssessmentRecord) => number);
  unresolved?: boolean;
  metadata?: ServiceFeeAssessmentMetadataUpdate;
  expectedSettledAt?: string | null;
  now?: Date;
}): Promise<ServiceFeeAssessmentRecord> {
  assertNonEmptyAssessmentKey(params.assessmentKey);
  assertNonNegativeSafeInteger(params.refundedProductMinor, 'refundedProductMinor');
  assertNonNegativeSafeInteger(params.refundedFeeMinor, 'refundedFeeMinor');
  if (typeof params.refundedGrossMinor === 'number') {
    assertNonNegativeSafeInteger(params.refundedGrossMinor, 'refundedGrossMinor');
  }
  const nowIso = toIsoTimestamp(params.now ?? new Date());

  const attemptUpdate = () =>
    params.store.transact(async store => {
      const existing = requireAssessment(
        params.assessmentKey,
        await store.findByAssessmentKey(params.assessmentKey)
      );
      const refundedGrossMinor =
        typeof params.refundedGrossMinor === 'function'
          ? params.refundedGrossMinor(existing)
          : params.refundedGrossMinor;
      if (refundedGrossMinor !== undefined) {
        assertNonNegativeSafeInteger(refundedGrossMinor, 'refundedGrossMinor');
      }

      if (params.refundedProductMinor < existing.refundedProductMinor) {
        throw new ServiceFeeAssessmentConflictError(
          existing.assessmentKey,
          'non_monotonic_refund',
          'refundedProductMinor',
          existing.refundedProductMinor,
          params.refundedProductMinor
        );
      }
      if (params.refundedFeeMinor < existing.refundedFeeMinor) {
        throw new ServiceFeeAssessmentConflictError(
          existing.assessmentKey,
          'non_monotonic_refund',
          'refundedFeeMinor',
          existing.refundedFeeMinor,
          params.refundedFeeMinor
        );
      }
      if (refundedGrossMinor !== undefined && refundedGrossMinor < existing.refundedGrossMinor) {
        throw new ServiceFeeAssessmentConflictError(
          existing.assessmentKey,
          'non_monotonic_refund',
          'refundedGrossMinor',
          existing.refundedGrossMinor,
          refundedGrossMinor
        );
      }
      if (params.refundedProductMinor > existing.settledProductMinor) {
        throw new ServiceFeeAssessmentConflictError(
          existing.assessmentKey,
          'refund_exceeds_settled',
          'refundedProductMinor',
          existing.settledProductMinor,
          params.refundedProductMinor
        );
      }
      if (params.refundedFeeMinor > existing.chargedFeeMinor) {
        throw new ServiceFeeAssessmentConflictError(
          existing.assessmentKey,
          'refund_exceeds_settled',
          'refundedFeeMinor',
          existing.chargedFeeMinor,
          params.refundedFeeMinor
        );
      }

      let nextMetadata: ServiceFeeAssessmentMetadata | undefined;
      if (params.unresolved !== undefined || params.metadata !== undefined) {
        const incomingMetadata =
          typeof params.metadata === 'function'
            ? params.metadata(existing.metadata)
            : params.metadata;
        const merged = sanitizeServiceFeeAssessmentMetadata(
          params.metadata === undefined
            ? existing.metadata
            : typeof params.metadata === 'function'
              ? incomingMetadata
              : { ...existing.metadata, ...incomingMetadata }
        );
        if (params.unresolved === true) {
          merged[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.REFUND_ALLOCATION_UNRESOLVED] = true;
        } else if (params.unresolved === false) {
          delete merged[SERVICE_FEE_ASSESSMENT_METADATA_KEYS.REFUND_ALLOCATION_UNRESOLVED];
        }
        nextMetadata = merged;
      }

      return store.update(
        existing.assessmentKey,
        {
          refundedProductMinor: params.refundedProductMinor,
          refundedFeeMinor: params.refundedFeeMinor,
          refundedGrossMinor: refundedGrossMinor ?? existing.refundedGrossMinor,
          ...(nextMetadata === undefined ? {} : { metadata: nextMetadata }),
          updatedAt: nowIso,
        },
        {
          ...(nextMetadata === undefined ? {} : { expectedMetadata: existing.metadata }),
          expectedRefunds: {
            refundedProductMinor: existing.refundedProductMinor,
            refundedFeeMinor: existing.refundedFeeMinor,
            refundedGrossMinor: existing.refundedGrossMinor,
          },
          expectedSettledAt:
            params.expectedSettledAt !== undefined ? params.expectedSettledAt : existing.settledAt,
        }
      );
    });

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await attemptUpdate();
    } catch (error) {
      if (
        !(error instanceof ServiceFeeAssessmentWriteConflictError) ||
        attempt >= MAX_REFUND_OBSERVATION_WRITE_ATTEMPTS - 1
      ) {
        throw error;
      }
    }
  }
}

export async function observeServiceFeeAssessmentDispute(params: {
  store: ServiceFeeAssessmentStore;
  assessmentKey: string;
  disputedFeeMinor: number;
  now?: Date;
}): Promise<ServiceFeeAssessmentRecord> {
  assertNonEmptyAssessmentKey(params.assessmentKey);
  assertNonNegativeSafeInteger(params.disputedFeeMinor, 'disputedFeeMinor');
  const nowIso = toIsoTimestamp(params.now ?? new Date());

  return params.store.transact(async store => {
    const existing = requireAssessment(
      params.assessmentKey,
      await store.findByAssessmentKey(params.assessmentKey)
    );

    if (params.disputedFeeMinor > existing.chargedFeeMinor) {
      throw new ServiceFeeAssessmentConflictError(
        existing.assessmentKey,
        'dispute_exceeds_settled',
        'disputedFeeMinor',
        existing.chargedFeeMinor,
        params.disputedFeeMinor
      );
    }

    return store.update(existing.assessmentKey, {
      disputedFeeMinor: params.disputedFeeMinor,
      updatedAt: nowIso,
    });
  });
}
