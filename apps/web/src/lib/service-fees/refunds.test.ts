import { describe, expect, test, jest } from '@jest/globals';
import Stripe from 'stripe';

import {
  markServiceFeeAssessmentCharged,
  observeServiceFeeAssessmentRefunds,
  prepareServiceFeeAssessmentDecision,
  sanitizeServiceFeeAssessmentMetadata,
  ServiceFeeAssessmentWriteConflictError,
  settleServiceFeeAssessment,
  upsertServiceFeeAssessment,
  type ServiceFeeAssessmentRecord,
} from '@kilocode/web-shared/lib/service-fees/assessments';
import { settleTrustedAutoTopUpInvoice } from '@kilocode/web-shared/lib/service-fees/checkout';
import {
  SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
  SERVICE_FEE_METADATA_TYPE,
  SERVICE_FEE_RATE_BASIS_POINTS,
  SERVICE_FEE_VERSION,
} from '@kilocode/web-shared/lib/service-fees/constants';
import {
  applyDeferredServiceFeeRefunds,
  buildServiceFeeRefundAllocationMetadata,
  buildUnresolvedServiceFeeRefundAllocationAlertText,
  isServiceFeeOnlyRefundedCharge,
  observeServiceFeeChargeRefunded,
  observeServiceFeeCreditNote,
  parseServiceFeeRefundAllocationMetadata,
  SERVICE_FEE_REFUND_ALLOCATION_UNRESOLVED,
  ServiceFeeObservationNotReadyError,
  type ServiceFeeChargeRefundObservation,
  type ServiceFeeCreditNoteObservation,
  type ServiceFeeRefundAssessmentStore,
  type ServiceFeeRefundObservationDependencies,
  type ServiceFeeRefundPage,
  type ServiceFeeRefundStripeClient,
  type UnresolvedServiceFeeRefundAllocationAlertInput,
} from '@/lib/service-fees/refunds';

const ACTIVATION = new Date(SERVICE_FEE_ACTIVATION_UNIX_SECONDS * 1000);
const ASSESSMENT_KEY = 'checkout:11111111-1111-4111-8111-111111111111';
const CHARGE_ID = 'ch_test_1';
const PAYMENT_INTENT_ID = 'pi_test_1';
const INVOICE_ID = 'in_test_1';
const PRODUCT_LINE_ID = 'il_product_1';
const FEE_LINE_ID = 'il_fee_1';

function cloneRecord(record: ServiceFeeAssessmentRecord): ServiceFeeAssessmentRecord {
  return { ...record, metadata: { ...record.metadata } };
}

function createMemoryRefundStore(): ServiceFeeRefundAssessmentStore {
  const rows = new Map<string, ServiceFeeAssessmentRecord>();
  const store: ServiceFeeRefundAssessmentStore = {
    async transact(fn) {
      return fn(store);
    },
    async findByAssessmentKey(assessmentKey) {
      const row = rows.get(assessmentKey);
      return row ? cloneRecord(row) : null;
    },
    async findByStripeChargeId(stripeChargeId) {
      const row = [...rows.values()].find(candidate => candidate.stripeChargeId === stripeChargeId);
      return row ? cloneRecord(row) : null;
    },
    async findByStripePaymentIntentId(stripePaymentIntentId) {
      const row = [...rows.values()].find(
        candidate => candidate.stripePaymentIntentId === stripePaymentIntentId
      );
      return row ? cloneRecord(row) : null;
    },
    async findByStripeInvoiceId(stripeInvoiceId) {
      const row = [...rows.values()].find(
        candidate => candidate.stripeInvoiceId === stripeInvoiceId
      );
      return row ? cloneRecord(row) : null;
    },
    async insert(record) {
      if (rows.has(record.assessmentKey)) {
        throw new Error(`duplicate assessment_key ${record.assessmentKey}`);
      }
      const copy = cloneRecord(record);
      rows.set(record.assessmentKey, copy);
      return cloneRecord(copy);
    },
    async update(assessmentKey, patch, options) {
      const existing = rows.get(assessmentKey);
      if (!existing) throw new Error(`missing ${assessmentKey}`);
      if (
        options?.expectedMetadata !== undefined &&
        JSON.stringify(sanitizeServiceFeeAssessmentMetadata(existing.metadata)) !==
          JSON.stringify(sanitizeServiceFeeAssessmentMetadata(options.expectedMetadata))
      ) {
        throw new ServiceFeeAssessmentWriteConflictError(assessmentKey);
      }
      if (
        options?.expectedRefunds !== undefined &&
        (existing.refundedProductMinor !== options.expectedRefunds.refundedProductMinor ||
          existing.refundedFeeMinor !== options.expectedRefunds.refundedFeeMinor ||
          existing.refundedGrossMinor !== options.expectedRefunds.refundedGrossMinor)
      ) {
        throw new ServiceFeeAssessmentWriteConflictError(assessmentKey);
      }
      if (
        options?.expectedSettledAt !== undefined &&
        existing.settledAt !== options.expectedSettledAt
      ) {
        throw new ServiceFeeAssessmentWriteConflictError(assessmentKey);
      }
      const next = {
        ...existing,
        ...patch,
        metadata:
          patch.metadata !== undefined
            ? sanitizeServiceFeeAssessmentMetadata(patch.metadata)
            : { ...existing.metadata },
      };
      rows.set(assessmentKey, next);
      return cloneRecord(next);
    },
  };
  return store;
}

async function persistChargedAssessment(
  store: ServiceFeeRefundAssessmentStore,
  stripeIds: {
    stripeChargeId?: string | null;
    stripePaymentIntentId?: string | null;
    stripeInvoiceId?: string | null;
    stripeInvoiceFeeItemId?: string | null;
    stripeInvoiceFeeLineItemId?: string | null;
  } = {
    stripeChargeId: CHARGE_ID,
    stripePaymentIntentId: PAYMENT_INTENT_ID,
    stripeInvoiceId: INVOICE_ID,
    stripeInvoiceFeeLineItemId: FEE_LINE_ID,
  }
) {
  const decision = await prepareServiceFeeAssessmentDecision({
    assessmentKey: ASSESSMENT_KEY,
    flow: 'personal_top_up',
    currency: 'usd',
    eligibilityCreatedAt: ACTIVATION,
    eligibleSubtotalMinor: 10_000,
    kiloUserId: 'user_1',
  });
  await upsertServiceFeeAssessment({
    store,
    decision,
    stripeIds,
    now: ACTIVATION,
  });
  return markServiceFeeAssessmentCharged({
    store,
    assessmentKey: ASSESSMENT_KEY,
    chargedFeeMinor: 500,
    now: ACTIVATION,
  });
}

async function persistSettledAssessment(
  store: ServiceFeeRefundAssessmentStore,
  stripeIds: {
    stripeChargeId?: string | null;
    stripePaymentIntentId?: string | null;
    stripeInvoiceId?: string | null;
    stripeInvoiceFeeItemId?: string | null;
    stripeInvoiceFeeLineItemId?: string | null;
  } = {
    stripeChargeId: CHARGE_ID,
    stripePaymentIntentId: PAYMENT_INTENT_ID,
    stripeInvoiceId: INVOICE_ID,
    stripeInvoiceFeeLineItemId: FEE_LINE_ID,
  }
) {
  await persistChargedAssessment(store, stripeIds);
  return settleServiceFeeAssessment({
    store,
    assessmentKey: ASSESSMENT_KEY,
    settledAt: ACTIVATION,
    settledProductMinor: 10_000,
    grossPaidMinor: 10_500,
    chargedFeeMinor: 500,
    now: ACTIVATION,
  });
}

function refund(
  overrides: Partial<Stripe.Refund> & Pick<Stripe.Refund, 'id' | 'amount'>
): Stripe.Refund {
  return {
    object: 'refund',
    balance_transaction: null,
    charge: CHARGE_ID,
    created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
    currency: 'usd',
    metadata: {},
    payment_intent: PAYMENT_INTENT_ID,
    reason: null,
    receipt_number: null,
    source_transfer_reversal: null,
    status: 'succeeded',
    transfer_reversal: null,
    ...overrides,
  } as Stripe.Refund;
}

function charge(
  overrides: Partial<ServiceFeeChargeRefundObservation> = {}
): ServiceFeeChargeRefundObservation {
  return {
    id: CHARGE_ID,
    amount: 10_500,
    amount_refunded: 10_500,
    payment_intent: PAYMENT_INTENT_ID,
    invoice: INVOICE_ID,
    refunds: { data: [], has_more: false },
    metadata: {},
    ...overrides,
  };
}

function invoiceLine(
  id: string,
  amount: number,
  fee: boolean,
  invoiceItemId?: string
): Stripe.InvoiceLineItem {
  return {
    id,
    object: 'line_item',
    amount,
    currency: 'usd',
    description: fee ? 'Service fee (5%)' : 'Credits',
    discountable: !fee,
    discount_amounts: null,
    discounts: [],
    invoice: INVOICE_ID,
    livemode: false,
    metadata: fee
      ? {
          type: SERVICE_FEE_METADATA_TYPE,
          serviceFeeVersion: SERVICE_FEE_VERSION,
          serviceFeeAssessmentKey: ASSESSMENT_KEY,
          serviceFeeRateBasisPoints: String(SERVICE_FEE_RATE_BASIS_POINTS),
        }
      : {},
    parent: invoiceItemId
      ? ({
          invoice_item_details: { invoice_item: invoiceItemId },
        } as Stripe.InvoiceLineItem['parent'])
      : null,
    period: { start: 1, end: 2 },
    pretax_credit_amounts: null,
    pricing: null,
    quantity: 1,
    quantity_decimal: Stripe.Decimal.from(1),
    subtotal: amount,
    subscription: null,
    taxes: null,
  } as Stripe.InvoiceLineItem;
}

function creditNoteLine(
  id: string,
  invoiceLineItem: string,
  amount: number
): Stripe.CreditNoteLineItem {
  return {
    id,
    object: 'credit_note_line_item',
    amount,
    description: null,
    discount_amount: 0,
    discount_amounts: [],
    invoice_line_item: invoiceLineItem,
    livemode: false,
    metadata: {},
    pretax_credit_amounts: [],
    quantity: 1,
    tax_rates: [],
    taxes: null,
    type: 'invoice_line_item',
    unit_amount: amount,
    unit_amount_decimal: Stripe.Decimal.from(amount),
  } as Stripe.CreditNoteLineItem;
}

function creditNote(params: {
  id: string;
  lines: Stripe.CreditNoteLineItem[];
  hasMore?: boolean;
  status?: Stripe.CreditNote.Status;
}): ServiceFeeCreditNoteObservation {
  return {
    id: params.id,
    invoice: INVOICE_ID,
    status: params.status ?? 'issued',
    lines: {
      object: 'list',
      data: params.lines,
      has_more: params.hasMore ?? false,
      url: `/v1/credit_notes/${params.id}/lines`,
    },
  } as ServiceFeeCreditNoteObservation;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushAsyncWork() {
  await new Promise<void>(resolve => setTimeout(resolve, 0));
}

function createStripeMock(
  options: {
    refundPages?: Array<{ data: Stripe.Refund[]; has_more: boolean }>;
    creditNotes?: ServiceFeeCreditNoteObservation[];
    creditNoteLinePages?: Record<
      string,
      Array<{ data: Stripe.CreditNoteLineItem[]; has_more: boolean }>
    >;
    invoiceLines?: Stripe.InvoiceLineItem[];
    listCreditNotes?: () => Promise<ServiceFeeRefundPage<ServiceFeeCreditNoteObservation>>;
  } = {}
): ServiceFeeRefundStripeClient & {
  refunds: { list: jest.Mock; create: jest.Mock };
  creditNotes: {
    list: jest.Mock;
    listLineItems: jest.Mock<
      (
        id: string,
        params?: { limit?: number; starting_after?: string }
      ) => Promise<ServiceFeeRefundPage<Stripe.CreditNoteLineItem>>
    >;
  };
  invoices: { listLineItems: jest.Mock };
} {
  const refundPages = options.refundPages ?? [];
  let refundPageIndex = 0;
  const listRefunds = jest.fn(async () => {
    const page = refundPages[refundPageIndex] ?? { data: [], has_more: false };
    refundPageIndex += 1;
    return page;
  });
  const createRefund = jest.fn(async () => {
    throw new Error('observe helpers must not create Stripe refunds');
  });
  const listCreditNotes = jest.fn(
    options.listCreditNotes ??
      (async () => ({
        data: options.creditNotes ?? [],
        has_more: false,
      }))
  );

  return {
    refunds: {
      list: listRefunds,
      create: createRefund,
    },
    creditNotes: {
      list: listCreditNotes,
      listLineItems: jest.fn(async (id: string) => {
        const pages = options.creditNoteLinePages?.[id];
        return pages?.[0] ?? { data: [], has_more: false };
      }),
    },
    invoices: {
      listLineItems: jest.fn(async () => ({
        data: options.invoiceLines ?? [
          invoiceLine(PRODUCT_LINE_ID, 10_000, false),
          invoiceLine(FEE_LINE_ID, 500, true),
        ],
        has_more: false,
      })),
    },
  };
}

describe('observeServiceFeeChargeRefunded', () => {
  test('maps a no-amount full remaining refund to full product and fee', async () => {
    const store = createMemoryRefundStore();
    await persistSettledAssessment(store);
    const stripe = createStripeMock();
    const sendAlert = jest.fn(
      async (_input: UnresolvedServiceFeeRefundAllocationAlertInput) => undefined
    );

    const result = await observeServiceFeeChargeRefunded({
      store,
      charge: charge({
        amount_refunded: 10_500,
        refunds: {
          data: [refund({ id: 're_full', amount: 10_500 })],
          has_more: false,
        },
      }),
      stripe,
      deps: { sendAlert },
    });

    expect(result.status).toBe('full');
    expect(result.createdStripeRefund).toBe(false);
    expect(result.assessment).toMatchObject({
      outcome: 'charged',
      refundedProductMinor: 10_000,
      refundedFeeMinor: 500,
      refundedGrossMinor: 10_500,
      metadata: {},
    });
    expect(sendAlert).not.toHaveBeenCalled();
    expect(stripe.refunds.create).not.toHaveBeenCalled();
  });

  test('records unresolved metadata when credit-note lookup throws and never auto-refunds', async () => {
    const store = createMemoryRefundStore();
    await persistSettledAssessment(store);
    const stripe = createStripeMock({
      listCreditNotes: async () => {
        throw new Error('stripe unavailable');
      },
    });
    const sendAlert = jest.fn(
      async (_input: UnresolvedServiceFeeRefundAllocationAlertInput) => undefined
    );

    const result = await observeServiceFeeChargeRefunded({
      store,
      charge: charge({
        amount_refunded: 2_000,
        refunds: {
          data: [refund({ id: 're_partial_lookup_failed', amount: 2_000 })],
          has_more: false,
        },
      }),
      stripe,
      deps: { sendAlert },
    });

    expect(result.status).toBe('unresolved');
    expect(result.createdStripeRefund).toBe(false);
    expect(result.assessment).toMatchObject({
      outcome: 'charged',
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      refundedGrossMinor: 2_000,
      metadata: { refund_allocation_unresolved: true },
    });
    expect(sendAlert).toHaveBeenCalledTimes(1);
    expect(stripe.refunds.create).not.toHaveBeenCalled();
  });

  test('records unresolved metadata and never auto-refunds an ambiguous partial charge refund', async () => {
    const store = createMemoryRefundStore();
    await persistSettledAssessment(store);
    const stripe = createStripeMock();
    const sendAlert = jest.fn(
      async (_input: UnresolvedServiceFeeRefundAllocationAlertInput) => undefined
    );

    const result = await observeServiceFeeChargeRefunded({
      store,
      charge: charge({
        amount_refunded: 2_000,
        refunds: {
          data: [refund({ id: 're_partial', amount: 2_000 })],
          has_more: false,
        },
      }),
      stripe,
      deps: { sendAlert },
    });

    expect(result.status).toBe('unresolved');
    expect(result.createdStripeRefund).toBe(false);
    expect(result.assessment).toMatchObject({
      outcome: 'charged',
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      refundedGrossMinor: 2_000,
      metadata: { refund_allocation_unresolved: true },
    });
    expect(sendAlert).toHaveBeenCalledTimes(1);
    const alert = sendAlert.mock.calls[0]?.[0];
    expect(alert.assessmentKey).toBe(ASSESSMENT_KEY);
    expect(buildUnresolvedServiceFeeRefundAllocationAlertText(alert)).toContain(
      `failure_code=${SERVICE_FEE_REFUND_ALLOCATION_UNRESOLVED}`
    );
    expect(stripe.refunds.create).not.toHaveBeenCalled();
  });

  test('applies a supplied trusted Kilo allocation on a partial refund', async () => {
    const store = createMemoryRefundStore();
    await persistSettledAssessment(store);
    const stripe = createStripeMock();

    const result = await observeServiceFeeChargeRefunded({
      store,
      charge: charge({
        amount_refunded: 2_100,
        refunds: {
          data: [refund({ id: 're_kilo', amount: 2_100 })],
          has_more: false,
        },
      }),
      stripe,
      trustedAllocation: { productMinor: 2_000, feeMinor: 100 },
    });

    expect(result.status).toBe('allocated');
    expect(result.assessment).toMatchObject({
      refundedProductMinor: 2_000,
      refundedFeeMinor: 100,
      refundedGrossMinor: 2_100,
      metadata: {},
    });
    expect(stripe.refunds.create).not.toHaveBeenCalled();
  });

  test('paginates an incomplete refund list before trusting Kilo refund metadata', async () => {
    const store = createMemoryRefundStore();
    await persistSettledAssessment(store);
    const first = refund({
      id: 're_page_1',
      amount: 2_100,
      metadata: buildServiceFeeRefundAllocationMetadata({ productMinor: 2_000, feeMinor: 100 }),
    });
    const second = refund({
      id: 're_page_2',
      amount: 2_100,
      metadata: buildServiceFeeRefundAllocationMetadata({ productMinor: 2_000, feeMinor: 100 }),
    });
    const stripe = createStripeMock({
      refundPages: [
        { data: [first], has_more: true },
        { data: [second], has_more: false },
      ],
    });

    const result = await observeServiceFeeChargeRefunded({
      store,
      charge: charge({
        amount_refunded: 4_200,
        refunds: { data: [first], has_more: true },
      }),
      stripe,
    });

    expect(stripe.refunds.list).toHaveBeenCalledTimes(2);
    expect(stripe.refunds.list).toHaveBeenNthCalledWith(1, {
      charge: CHARGE_ID,
      limit: 100,
    });
    expect(stripe.refunds.list).toHaveBeenNthCalledWith(2, {
      charge: CHARGE_ID,
      limit: 100,
      starting_after: 're_page_1',
    });
    expect(result.status).toBe('allocated');
    expect(result.assessment).toMatchObject({
      refundedProductMinor: 4_000,
      refundedFeeMinor: 200,
      refundedGrossMinor: 4_200,
    });
    expect(parseServiceFeeRefundAllocationMetadata(first.metadata)).toEqual({
      productMinor: 2_000,
      feeMinor: 100,
    });
    expect(stripe.refunds.create).not.toHaveBeenCalled();
  });

  test('resolves the assessment by payment intent or invoice when charge id is not yet linked', async () => {
    const byPaymentIntent = createMemoryRefundStore();
    await persistSettledAssessment(byPaymentIntent, {
      stripeChargeId: null,
      stripePaymentIntentId: PAYMENT_INTENT_ID,
      stripeInvoiceId: null,
    });
    const piResult = await observeServiceFeeChargeRefunded({
      store: byPaymentIntent,
      charge: charge({
        id: 'ch_unlinked',
        invoice: null,
        amount_refunded: 10_500,
        refunds: { data: [refund({ id: 're_pi', amount: 10_500 })], has_more: false },
      }),
    });
    expect(piResult.status).toBe('full');
    expect(piResult.assessment?.assessmentKey).toBe(ASSESSMENT_KEY);

    const byInvoice = createMemoryRefundStore();
    await persistSettledAssessment(byInvoice, {
      stripeChargeId: null,
      stripePaymentIntentId: null,
      stripeInvoiceId: INVOICE_ID,
      stripeInvoiceFeeLineItemId: FEE_LINE_ID,
    });
    const invoiceResult = await observeServiceFeeChargeRefunded({
      store: byInvoice,
      charge: charge({
        id: 'ch_invoice_only',
        payment_intent: null,
        amount_refunded: 10_500,
        refunds: { data: [refund({ id: 're_in', amount: 10_500 })], has_more: false },
      }),
    });
    expect(invoiceResult.status).toBe('full');
    expect(invoiceResult.assessment?.refundedFeeMinor).toBe(500);
  });

  test('uses credit-note line allocation to resolve a previously unresolved partial refund', async () => {
    const store = createMemoryRefundStore();
    await persistSettledAssessment(store, {
      stripeChargeId: CHARGE_ID,
      stripePaymentIntentId: PAYMENT_INTENT_ID,
      stripeInvoiceId: INVOICE_ID,
      stripeInvoiceFeeItemId: 'ii_fee_1',
      stripeInvoiceFeeLineItemId: FEE_LINE_ID,
    });
    const sendAlert = jest.fn(
      async (_input: UnresolvedServiceFeeRefundAllocationAlertInput) => undefined
    );
    const note = creditNote({
      id: 'cn_1',
      lines: [
        creditNoteLine('cnli_product', PRODUCT_LINE_ID, 2_000),
        creditNoteLine('cnli_fee', FEE_LINE_ID, 100),
      ],
    });
    const stripe = createStripeMock({
      creditNotes: [note],
      invoiceLines: [
        invoiceLine(PRODUCT_LINE_ID, 10_000, false),
        invoiceLine(FEE_LINE_ID, 500, true),
      ],
    });

    const unresolved = await observeServiceFeeChargeRefunded({
      store,
      charge: charge({
        amount_refunded: 2_100,
        refunds: { data: [refund({ id: 're_open', amount: 2_100 })], has_more: false },
      }),
      deps: { sendAlert },
    });
    expect(unresolved.status).toBe('unresolved');
    expect(unresolved.assessment?.metadata.refund_allocation_unresolved).toBe(true);

    const allocated = await observeServiceFeeCreditNote({
      store,
      creditNote: note,
      stripe,
    });
    expect(allocated.status).toBe('allocated');
    expect(allocated.createdStripeRefund).toBe(false);
    expect(allocated.assessment).toMatchObject({
      refundedProductMinor: 2_000,
      refundedFeeMinor: 100,
      refundedGrossMinor: 2_100,
      stripeInvoiceFeeItemId: 'ii_fee_1',
      stripeInvoiceFeeLineItemId: FEE_LINE_ID,
      metadata: {},
    });

    const retry = await observeServiceFeeCreditNote({
      store,
      creditNote: note,
      stripe,
    });
    expect(retry.assessment).toMatchObject({
      refundedProductMinor: 2_000,
      refundedFeeMinor: 100,
    });
  });

  test('preserves Stripe resource receivers across paginated refund and credit-note observations', async () => {
    const store = createMemoryRefundStore();
    await persistSettledAssessment(store, {
      stripeChargeId: CHARGE_ID,
      stripePaymentIntentId: PAYMENT_INTENT_ID,
      stripeInvoiceId: INVOICE_ID,
    });
    const firstProduct = creditNoteLine('cnli_first_product', PRODUCT_LINE_ID, 2_000);
    const firstFee = creditNoteLine('cnli_first_fee', FEE_LINE_ID, 100);
    const secondProduct = creditNoteLine('cnli_second_product', PRODUCT_LINE_ID, 3_000);
    const secondFee = creditNoteLine('cnli_second_fee', FEE_LINE_ID, 150);
    const firstNote = creditNote({
      id: 'cn_first_page',
      lines: [firstProduct],
      hasMore: true,
    });
    const secondNote = creditNote({
      id: 'cn_second_page',
      lines: [secondProduct],
      hasMore: true,
    });
    const noteLines = new Map<string, [Stripe.CreditNoteLineItem, Stripe.CreditNoteLineItem]>([
      [firstNote.id, [firstProduct, firstFee]],
      [secondNote.id, [secondProduct, secondFee]],
    ]);
    const creditNotes: NonNullable<ServiceFeeRefundStripeClient['creditNotes']> = {
      async list(params) {
        if (this !== creditNotes) throw new Error('creditNotes.list lost its resource receiver');
        expect(params.invoice).toBe(INVOICE_ID);
        if (params.starting_after === undefined) {
          return { data: [firstNote], has_more: true };
        }
        if (params.starting_after === firstNote.id) {
          return { data: [secondNote], has_more: false };
        }
        throw new Error(`unexpected credit-note cursor ${params.starting_after}`);
      },
      async listLineItems(id, params) {
        if (this !== creditNotes) {
          throw new Error('creditNotes.listLineItems lost its resource receiver');
        }
        const lines = noteLines.get(id);
        if (!lines) throw new Error(`unexpected credit note ${id}`);
        const [product, fee] = lines;
        if (params?.starting_after === undefined) {
          return { data: [product], has_more: true };
        }
        if (params.starting_after === product.id) {
          return { data: [fee], has_more: false };
        }
        throw new Error(`unexpected credit-note line cursor ${params.starting_after}`);
      },
    };
    const invoices: NonNullable<ServiceFeeRefundStripeClient['invoices']> = {
      async listLineItems(id, params) {
        if (this !== invoices) throw new Error('invoices.listLineItems lost its resource receiver');
        expect(id).toBe(INVOICE_ID);
        if (params?.starting_after === undefined) {
          return {
            data: [invoiceLine(PRODUCT_LINE_ID, 10_000, false)],
            has_more: true,
          };
        }
        if (params.starting_after === PRODUCT_LINE_ID) {
          return { data: [invoiceLine(FEE_LINE_ID, 500, true)], has_more: false };
        }
        throw new Error(`unexpected invoice-line cursor ${params.starting_after}`);
      },
    };
    const firstRefund = refund({ id: 're_first_page', amount: 2_100 });
    const secondRefund = refund({ id: 're_second_page', amount: 3_150 });
    const stripe = {
      creditNotes,
      invoices,
      refunds: {
        ...createStripeMock().refunds,
        list: jest.fn(
          async (params: Parameters<ServiceFeeRefundStripeClient['refunds']['list']>[0]) => {
            expect(params.charge).toBe(CHARGE_ID);
            if (params.starting_after === undefined) {
              return { data: [firstRefund], has_more: true };
            }
            if (params.starting_after === firstRefund.id) {
              return { data: [secondRefund], has_more: false };
            }
            throw new Error(`unexpected refund cursor ${params.starting_after}`);
          }
        ),
      },
    };
    const partialCharge = charge({
      amount_refunded: 5_250,
      refunds: { data: [firstRefund], has_more: true },
    });
    const sendAlert = jest.fn(
      async (_input: UnresolvedServiceFeeRefundAllocationAlertInput) => undefined
    );
    const observation = {
      store,
      charge: partialCharge,
      stripe,
      now: ACTIVATION,
      deps: { sendAlert },
    };

    const result = await observeServiceFeeChargeRefunded(observation);

    expect(result).toMatchObject({
      status: 'allocated',
      refundedProductMinor: 5_000,
      refundedFeeMinor: 250,
      refundedGrossMinor: 5_250,
      createdStripeRefund: false,
    });
    expect(result.assessment).toMatchObject({
      outcome: 'charged',
      refundedProductMinor: 5_000,
      refundedFeeMinor: 250,
      refundedGrossMinor: 5_250,
      stripeInvoiceFeeLineItemId: null,
      metadata: {},
    });
    const persisted = await store.findByAssessmentKey(ASSESSMENT_KEY);
    expect(persisted).toEqual(result.assessment);
    expect(stripe.refunds.list).toHaveBeenCalledTimes(2);

    const refundReplay = await observeServiceFeeChargeRefunded(observation);
    expect(refundReplay).toEqual(result);
    expect(stripe.refunds.list).toHaveBeenCalledTimes(4);
    const creditNoteReplay = await observeServiceFeeCreditNote({
      store,
      creditNote: secondNote,
      stripe,
      now: ACTIVATION,
    });
    expect(creditNoteReplay).toEqual(result);
    expect(await store.findByAssessmentKey(ASSESSMENT_KEY)).toEqual(persisted);
    expect(sendAlert).not.toHaveBeenCalled();
    expect(stripe.refunds.create).not.toHaveBeenCalled();
  });

  test('classifies a fee line by its backing InvoiceItem when line metadata is absent', async () => {
    const store = createMemoryRefundStore();
    await persistSettledAssessment(store, {
      stripeChargeId: CHARGE_ID,
      stripePaymentIntentId: PAYMENT_INTENT_ID,
      stripeInvoiceId: INVOICE_ID,
      stripeInvoiceFeeItemId: 'ii_fee_1',
    });
    const note = creditNote({
      id: 'cn_invoice_item',
      lines: [
        creditNoteLine('cnli_product', PRODUCT_LINE_ID, 2_000),
        creditNoteLine('cnli_fee', FEE_LINE_ID, 100),
      ],
    });
    const stripe = createStripeMock({
      creditNotes: [note],
      invoiceLines: [
        invoiceLine(PRODUCT_LINE_ID, 10_000, false),
        invoiceLine(FEE_LINE_ID, 500, false, 'ii_fee_1'),
      ],
    });

    const allocated = await observeServiceFeeCreditNote({ store, creditNote: note, stripe });

    expect(allocated.assessment).toMatchObject({
      refundedProductMinor: 2_000,
      refundedFeeMinor: 100,
      stripeInvoiceFeeItemId: 'ii_fee_1',
      stripeInvoiceFeeLineItemId: null,
    });
  });

  test('ignores refunds with no matching assessment', async () => {
    const store = createMemoryRefundStore();
    const result = await observeServiceFeeChargeRefunded({
      store,
      charge: charge({
        amount_refunded: 10_500,
        refunds: { data: [refund({ id: 're_unknown', amount: 10_500 })], has_more: false },
      }),
    });
    expect(result).toEqual({
      status: 'ignored',
      assessment: null,
      refundedGrossMinor: 10_500,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      createdStripeRefund: false,
    });
  });

  test('out-of-order full refund before paid persists gross and converges after settlement', async () => {
    const store = createMemoryRefundStore();
    await persistChargedAssessment(store);
    const fullCharge = charge({
      amount_refunded: 10_500,
      refunds: { data: [refund({ id: 're_before_paid', amount: 10_500 })], has_more: false },
    });

    await expect(
      observeServiceFeeChargeRefunded({
        store,
        charge: fullCharge,
      })
    ).rejects.toBeInstanceOf(ServiceFeeObservationNotReadyError);

    const pending = await store.findByAssessmentKey(ASSESSMENT_KEY);
    expect(pending).toMatchObject({
      settledAt: null,
      refundedGrossMinor: 10_500,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      outcome: 'charged',
    });

    await expect(
      observeServiceFeeChargeRefunded({
        store,
        charge: fullCharge,
      })
    ).rejects.toBeInstanceOf(ServiceFeeObservationNotReadyError);
    expect(await store.findByAssessmentKey(ASSESSMENT_KEY)).toMatchObject({
      refundedGrossMinor: 10_500,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
    });

    const settled = await settleServiceFeeAssessment({
      store,
      assessmentKey: ASSESSMENT_KEY,
      settledAt: ACTIVATION,
      settledProductMinor: 10_000,
      grossPaidMinor: 10_500,
      chargedFeeMinor: 500,
      now: ACTIVATION,
    });
    const applied = await applyDeferredServiceFeeRefunds({
      store,
      assessment: settled,
    });
    expect(applied).toMatchObject({
      refundedProductMinor: 10_000,
      refundedFeeMinor: 500,
      refundedGrossMinor: 10_500,
      outcome: 'charged',
    });

    const replay = await observeServiceFeeChargeRefunded({
      store,
      charge: fullCharge,
    });
    expect(replay.status).toBe('full');
    expect(replay.createdStripeRefund).toBe(false);
    expect(replay.assessment).toMatchObject({
      refundedProductMinor: 10_000,
      refundedFeeMinor: 500,
      refundedGrossMinor: 10_500,
    });
  });

  test('throws for a credit note that arrives before settlement so Stripe retries', async () => {
    const store = createMemoryRefundStore();
    await persistChargedAssessment(store);
    const note = creditNote({
      id: 'cn_before_paid',
      lines: [
        creditNoteLine('cnli_product', PRODUCT_LINE_ID, 2_000),
        creditNoteLine('cnli_fee', FEE_LINE_ID, 100),
      ],
    });

    await expect(
      observeServiceFeeCreditNote({
        store,
        creditNote: note,
      })
    ).rejects.toBeInstanceOf(ServiceFeeObservationNotReadyError);
    expect(await store.findByAssessmentKey(ASSESSMENT_KEY)).toMatchObject({
      settledAt: null,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      refundedGrossMinor: 0,
      metadata: {
        refund_allocation_unresolved: true,
        pre_settlement_credit_note_refunds: {
          cn_before_paid: {
            grossMinor: 2_100,
            productMinor: 2_000,
            feeMinor: 100,
            complete: true,
          },
        },
      },
    });
  });

  test('pre-settlement full product credit note withholds auto-top-up credits on settlement', async () => {
    const store = createMemoryRefundStore();
    await persistChargedAssessment(store);
    const note = creditNote({
      id: 'cn_before_paid_full_product',
      lines: [creditNoteLine('cnli_product', PRODUCT_LINE_ID, 10_000)],
    });

    await expect(
      observeServiceFeeCreditNote({
        store,
        creditNote: note,
      })
    ).rejects.toBeInstanceOf(ServiceFeeObservationNotReadyError);
    expect(await store.findByAssessmentKey(ASSESSMENT_KEY)).toMatchObject({
      settledAt: null,
      refundedGrossMinor: 0,
      metadata: { refund_allocation_unresolved: true },
    });

    const result = await settleTrustedAutoTopUpInvoice({
      invoice: {
        id: INVOICE_ID,
        amount_paid: 10_500,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        metadata: {
          serviceFeeAssessmentKey: ASSESSMENT_KEY,
          serviceFeePrincipalMinor: '10000',
        },
        status_transitions: {
          finalized_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          marked_uncollectible_at: null,
          paid_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          voided_at: null,
        },
        customer: 'cus_1',
      },
      chargeId: CHARGE_ID,
      kiloUserId: 'user_1',
      flow: 'personal_auto_top_up',
      deps: { store },
    });

    expect(result).toMatchObject({
      shouldCredit: false,
      principalMinor: 0,
      chargedFeeMinor: 500,
      grossPaidMinor: 10_500,
    });
  });

  test('accumulates distinct pre-settlement credit notes without Stripe access', async () => {
    const store = createMemoryRefundStore();
    await persistChargedAssessment(store);
    const first = creditNote({
      id: 'cn_before_paid_partial_1',
      lines: [creditNoteLine('cnli_pre_1', PRODUCT_LINE_ID, 2_000)],
    });
    const second = creditNote({
      id: 'cn_before_paid_partial_2',
      lines: [creditNoteLine('cnli_pre_2', PRODUCT_LINE_ID, 3_000)],
    });

    await expect(observeServiceFeeCreditNote({ store, creditNote: first })).rejects.toBeInstanceOf(
      ServiceFeeObservationNotReadyError
    );
    await expect(observeServiceFeeCreditNote({ store, creditNote: first })).rejects.toBeInstanceOf(
      ServiceFeeObservationNotReadyError
    );
    expect(await store.findByAssessmentKey(ASSESSMENT_KEY)).toMatchObject({
      refundedGrossMinor: 0,
    });

    await expect(observeServiceFeeCreditNote({ store, creditNote: second })).rejects.toBeInstanceOf(
      ServiceFeeObservationNotReadyError
    );
    expect(await store.findByAssessmentKey(ASSESSMENT_KEY)).toMatchObject({
      settledAt: null,
      refundedGrossMinor: 0,
      metadata: {
        refund_allocation_unresolved: true,
        pre_settlement_credit_note_refunds: {
          cn_before_paid_partial_1: {
            grossMinor: 2_000,
            productMinor: 2_000,
            feeMinor: 0,
            complete: true,
          },
          cn_before_paid_partial_2: {
            grossMinor: 3_000,
            productMinor: 3_000,
            feeMinor: 0,
            complete: true,
          },
        },
      },
    });
  });

  test('pre-settlement credit note pagination sums lines when amount is absent', async () => {
    const store = createMemoryRefundStore();
    await persistChargedAssessment(store);
    const firstPageLine = creditNoteLine('cnli_paged_1', PRODUCT_LINE_ID, 1_000);
    const secondPageLine = creditNoteLine('cnli_paged_2', PRODUCT_LINE_ID, 500);
    const note = creditNote({
      id: 'cn_before_paid_paged',
      lines: [firstPageLine],
      hasMore: true,
    });
    const stripe = createStripeMock({ creditNotes: [note] });
    stripe.creditNotes.listLineItems.mockImplementation(
      async (id: string, params?: { limit?: number; starting_after?: string }) => {
        expect(id).toBe(note.id);
        if (params?.starting_after === undefined) {
          return { data: [firstPageLine], has_more: true };
        }
        if (params.starting_after === firstPageLine.id) {
          return { data: [secondPageLine], has_more: false };
        }
        throw new Error(`unexpected credit-note line cursor ${params.starting_after}`);
      }
    );

    await expect(
      observeServiceFeeCreditNote({ store, creditNote: note, stripe })
    ).rejects.toBeInstanceOf(ServiceFeeObservationNotReadyError);
    expect(await store.findByAssessmentKey(ASSESSMENT_KEY)).toMatchObject({
      refundedGrossMinor: 0,
      metadata: {
        pre_settlement_credit_note_refunds: {
          cn_before_paid_paged: {
            grossMinor: 1_500,
            productMinor: 1_500,
            feeMinor: 0,
            complete: true,
          },
        },
      },
    });
  });

  test('voided pre-settlement credit note releases the settlement gate', async () => {
    const store = createMemoryRefundStore();
    await persistChargedAssessment(store);
    const note = creditNote({
      id: 'cn_before_paid_voided',
      lines: [creditNoteLine('cnli_voided_product', PRODUCT_LINE_ID, 10_000)],
    });
    await expect(observeServiceFeeCreditNote({ store, creditNote: note })).rejects.toBeInstanceOf(
      ServiceFeeObservationNotReadyError
    );

    await expect(
      observeServiceFeeCreditNote({
        store,
        creditNote: creditNote({ id: note.id, status: 'void', lines: [] }),
      })
    ).rejects.toBeInstanceOf(ServiceFeeObservationNotReadyError);

    const record = await store.findByAssessmentKey(ASSESSMENT_KEY);
    expect(record).toMatchObject({
      settledAt: null,
      refundedGrossMinor: 0,
      metadata: { pre_settlement_credit_note_refunds: {} },
    });
    expect(record?.metadata.refund_allocation_unresolved).toBeUndefined();

    const result = await settleTrustedAutoTopUpInvoice({
      invoice: {
        id: INVOICE_ID,
        amount_paid: 10_500,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        metadata: {
          serviceFeeAssessmentKey: ASSESSMENT_KEY,
          serviceFeePrincipalMinor: '10000',
        },
        status_transitions: {
          finalized_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          marked_uncollectible_at: null,
          paid_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          voided_at: null,
        },
        customer: 'cus_1',
      },
      chargeId: CHARGE_ID,
      kiloUserId: 'user_1',
      flow: 'personal_auto_top_up',
      deps: { store },
    });

    expect(result).toMatchObject({
      shouldCredit: true,
      principalMinor: 10_000,
      chargedFeeMinor: 500,
      grossPaidMinor: 10_500,
    });
  });

  test('captures pre-settlement credit-note listing failures and keeps the current note gross', async () => {
    const store = createMemoryRefundStore();
    await persistChargedAssessment(store);
    const note: ServiceFeeCreditNoteObservation = {
      ...creditNote({
        id: 'cn_before_paid_listing_failed',
        lines: [creditNoteLine('cnli_listing_failed', PRODUCT_LINE_ID, 2_000)],
      }),
      amount: 2_000,
    };
    const stripe = createStripeMock({
      listCreditNotes: async () => {
        throw new Error('stripe unavailable');
      },
    });
    const captureException = jest.fn();

    await expect(
      observeServiceFeeCreditNote({
        store,
        creditNote: note,
        stripe,
        deps: {
          captureException: captureException as unknown as NonNullable<
            ServiceFeeRefundObservationDependencies['captureException']
          >,
        },
      })
    ).rejects.toBeInstanceOf(ServiceFeeObservationNotReadyError);

    expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { source: 'service_fee_pre_settlement_credit_note_observation' },
      extra: {
        assessmentKey: ASSESSMENT_KEY,
        invoiceId: INVOICE_ID,
        creditNoteId: note.id,
      },
    });
    expect(await store.findByAssessmentKey(ASSESSMENT_KEY)).toMatchObject({
      refundedGrossMinor: 0,
      metadata: {
        refund_allocation_unresolved: true,
        pre_settlement_credit_note_refunds: {
          cn_before_paid_listing_failed: {
            grossMinor: 2_000,
            productMinor: 2_000,
            feeMinor: 0,
            complete: true,
          },
        },
      },
    });
  });

  test('voided pre-settlement credit note does not resurrect after post-settlement resolution', async () => {
    const store = createMemoryRefundStore();
    await persistChargedAssessment(store);
    await store.update(ASSESSMENT_KEY, {
      refundedGrossMinor: 10_500,
      metadata: { pre_settlement_credit_note_refunds: {} },
    });
    await settleServiceFeeAssessment({
      store,
      assessmentKey: ASSESSMENT_KEY,
      settledAt: ACTIVATION,
      settledProductMinor: 10_000,
      grossPaidMinor: 10_500,
      chargedFeeMinor: 500,
      now: ACTIVATION,
    });

    const resolved = await observeServiceFeeAssessmentRefunds({
      store,
      assessmentKey: ASSESSMENT_KEY,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      refundedGrossMinor: 10_500,
      unresolved: false,
      now: ACTIVATION,
    });
    expect(resolved.metadata.pre_settlement_credit_note_refunds).toEqual({});

    const deferred = await applyDeferredServiceFeeRefunds({
      store,
      assessment: resolved,
      now: ACTIVATION,
    });
    expect(deferred).toMatchObject({
      refundedGrossMinor: 10_500,
      refundedProductMinor: 10_000,
      refundedFeeMinor: 500,
    });
    expect(deferred.metadata).toEqual({});
  });

  test('post-settlement voided credit note does not carry its ledger gross into refunded gross', async () => {
    const store = createMemoryRefundStore();
    await persistSettledAssessment(store);
    const voidNote = creditNote({ id: 'cn_post_void_only', status: 'void', lines: [] });
    await store.update(ASSESSMENT_KEY, {
      metadata: {
        pre_settlement_credit_note_refunds: {
          cn_post_void_only: {
            grossMinor: 2_000,
            productMinor: 2_000,
            feeMinor: 0,
            complete: true,
          },
        },
      },
    });
    const stripe = createStripeMock({ creditNotes: [voidNote] });

    const result = await observeServiceFeeCreditNote({
      store,
      creditNote: voidNote,
      stripe,
    });

    expect(result.assessment).toMatchObject({
      refundedGrossMinor: 0,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
    });
    expect(result.assessment?.metadata).toEqual({});
  });

  test('post-settlement voided credit note keeps remaining active ledger gross only', async () => {
    const store = createMemoryRefundStore();
    await persistSettledAssessment(store);
    const activeNote = creditNote({
      id: 'cn_post_active',
      lines: [creditNoteLine('cnli_post_active', PRODUCT_LINE_ID, 3_000)],
    });
    const voidNote = creditNote({ id: 'cn_post_void', status: 'void', lines: [] });
    await store.update(ASSESSMENT_KEY, {
      metadata: {
        pre_settlement_credit_note_refunds: {
          cn_post_active: {
            grossMinor: 3_000,
            productMinor: 3_000,
            feeMinor: 0,
            complete: true,
          },
          cn_post_void: {
            grossMinor: 2_000,
            productMinor: 2_000,
            feeMinor: 0,
            complete: true,
          },
        },
      },
    });
    const stripe = createStripeMock({ creditNotes: [activeNote, voidNote] });

    const result = await observeServiceFeeCreditNote({
      store,
      creditNote: voidNote,
      stripe,
    });

    expect(result.assessment).toMatchObject({
      refundedGrossMinor: 3_000,
      refundedProductMinor: 3_000,
      refundedFeeMinor: 0,
    });
    expect(result.assessment?.metadata).toEqual({});
  });

  test('captures non-integer pre-settlement credit-note amounts without dropping the ledger entry', async () => {
    const store = createMemoryRefundStore();
    await persistChargedAssessment(store);
    const line = {
      ...creditNoteLine('cnli_invalid_amount', PRODUCT_LINE_ID, 1_000),
      amount: 1_000.5,
    } as Stripe.CreditNoteLineItem;
    const note = creditNote({ id: 'cn_before_paid_invalid_amount', lines: [line] });
    const captureException = jest.fn();

    await expect(
      observeServiceFeeCreditNote({
        store,
        creditNote: note,
        deps: {
          captureException: captureException as unknown as NonNullable<
            ServiceFeeRefundObservationDependencies['captureException']
          >,
        },
      })
    ).rejects.toBeInstanceOf(ServiceFeeObservationNotReadyError);

    expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { source: 'service_fee_pre_settlement_credit_note_observation' },
      extra: {
        assessmentKey: ASSESSMENT_KEY,
        invoiceId: INVOICE_ID,
        creditNoteId: note.id,
      },
    });
    expect(await store.findByAssessmentKey(ASSESSMENT_KEY)).toMatchObject({
      metadata: {
        pre_settlement_credit_note_refunds: {
          cn_before_paid_invalid_amount: {
            grossMinor: 1_001,
            productMinor: 1_001,
            feeMinor: 0,
            complete: false,
          },
        },
      },
    });
  });

  test('listCreditNoteLines failures preserve already-persisted pre-settlement amounts', async () => {
    const store = createMemoryRefundStore();
    await persistChargedAssessment(store);
    const first = creditNote({
      id: 'cn_before_paid_preserved',
      lines: [creditNoteLine('cnli_preserved', PRODUCT_LINE_ID, 2_000)],
    });
    await expect(observeServiceFeeCreditNote({ store, creditNote: first })).rejects.toBeInstanceOf(
      ServiceFeeObservationNotReadyError
    );

    const updated = creditNote({ id: first.id, lines: [], hasMore: true });
    const stripe = createStripeMock({ creditNotes: [updated] });
    stripe.creditNotes.listLineItems.mockRejectedValue(new Error('stripe unavailable'));
    const captureException = jest.fn();

    await expect(
      observeServiceFeeCreditNote({
        store,
        creditNote: updated,
        stripe,
        deps: {
          captureException: captureException as unknown as NonNullable<
            ServiceFeeRefundObservationDependencies['captureException']
          >,
        },
      })
    ).rejects.toBeInstanceOf(ServiceFeeObservationNotReadyError);

    expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { source: 'service_fee_pre_settlement_credit_note_observation' },
      extra: {
        assessmentKey: ASSESSMENT_KEY,
        invoiceId: INVOICE_ID,
        creditNoteId: updated.id,
      },
    });
    expect(await store.findByAssessmentKey(ASSESSMENT_KEY)).toMatchObject({
      metadata: {
        pre_settlement_credit_note_refunds: {
          cn_before_paid_preserved: {
            grossMinor: 2_000,
            productMinor: 2_000,
            feeMinor: 0,
            complete: true,
          },
        },
      },
    });
  });

  test('merges concurrent pre-settlement credit notes from latest assessment metadata', async () => {
    const store = createMemoryRefundStore();
    await persistChargedAssessment(store);
    const allEntered = deferred<void>();
    let lineReads = 0;
    const stripe: ServiceFeeRefundStripeClient = {
      refunds: {
        list: jest.fn(async () => ({ data: [], has_more: false })),
      },
      invoices: {
        listLineItems: jest.fn(async () => {
          lineReads += 1;
          if (lineReads === 2) allEntered.resolve();
          await allEntered.promise;
          return {
            data: [
              invoiceLine(PRODUCT_LINE_ID, 10_000, false),
              invoiceLine(FEE_LINE_ID, 500, true),
            ],
            has_more: false,
          };
        }),
      },
    };
    const first = creditNote({
      id: 'cn_race_first',
      lines: [creditNoteLine('cnli_race_1', PRODUCT_LINE_ID, 2_000)],
    });
    const second = creditNote({
      id: 'cn_race_second',
      lines: [creditNoteLine('cnli_race_2', PRODUCT_LINE_ID, 3_000)],
    });

    const results = await Promise.allSettled([
      observeServiceFeeCreditNote({ store, creditNote: first, stripe }),
      observeServiceFeeCreditNote({ store, creditNote: second, stripe }),
    ]);

    for (const result of results) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(ServiceFeeObservationNotReadyError);
      }
    }
    const record = await store.findByAssessmentKey(ASSESSMENT_KEY);
    expect(record?.metadata.pre_settlement_credit_note_refunds).toMatchObject({
      cn_race_first: {
        grossMinor: 2_000,
        productMinor: 2_000,
        feeMinor: 0,
        complete: true,
      },
      cn_race_second: {
        grossMinor: 3_000,
        productMinor: 3_000,
        feeMinor: 0,
        complete: true,
      },
    });
  });

  test('does not regress pre-settlement charge refund gross from stale credit-note observations', async () => {
    const store = createMemoryRefundStore();
    await persistChargedAssessment(store);
    await expect(
      observeServiceFeeChargeRefunded({
        store,
        charge: charge({
          amount_refunded: 1_000,
          refunds: { data: [], has_more: false },
        }),
      })
    ).rejects.toBeInstanceOf(ServiceFeeObservationNotReadyError);

    const entered = deferred<void>();
    const release = deferred<void>();
    const stripe: ServiceFeeRefundStripeClient = {
      refunds: {
        list: jest.fn(async () => ({ data: [], has_more: false })),
      },
      invoices: {
        listLineItems: jest.fn(async () => {
          entered.resolve();
          await release.promise;
          return {
            data: [
              invoiceLine(PRODUCT_LINE_ID, 10_000, false),
              invoiceLine(FEE_LINE_ID, 500, true),
            ],
            has_more: false,
          };
        }),
      },
    };
    const note = creditNote({
      id: 'cn_race_charge',
      lines: [creditNoteLine('cnli_race_charge', PRODUCT_LINE_ID, 250)],
    });

    const pendingNote = observeServiceFeeCreditNote({ store, creditNote: note, stripe });
    await entered.promise;
    await expect(
      observeServiceFeeChargeRefunded({
        store,
        charge: charge({
          amount_refunded: 2_000,
          refunds: { data: [], has_more: false },
        }),
      })
    ).rejects.toBeInstanceOf(ServiceFeeObservationNotReadyError);
    release.resolve();
    await expect(pendingNote).rejects.toBeInstanceOf(ServiceFeeObservationNotReadyError);

    const record = await store.findByAssessmentKey(ASSESSMENT_KEY);
    expect(record?.metadata).toMatchObject({
      pre_settlement_charge_refunded_gross_minor: 2_000,
      pre_settlement_credit_note_refunds: {
        cn_race_charge: {
          grossMinor: 250,
          productMinor: 250,
          feeMinor: 0,
          complete: true,
        },
      },
    });
  });

  test('authoritative voided credit note overrides a delayed active event', async () => {
    const store = createMemoryRefundStore();
    await persistChargedAssessment(store);
    const activeEvent = creditNote({
      id: 'cn_delayed_active',
      lines: [creditNoteLine('cnli_delayed', PRODUCT_LINE_ID, 2_000)],
    });
    const stripe = createStripeMock({
      creditNotes: [creditNote({ id: activeEvent.id, status: 'void', lines: [] })],
    });

    await expect(
      observeServiceFeeCreditNote({ store, creditNote: activeEvent, stripe })
    ).rejects.toBeInstanceOf(ServiceFeeObservationNotReadyError);

    const record = await store.findByAssessmentKey(ASSESSMENT_KEY);
    expect(record?.metadata.pre_settlement_credit_note_refunds).toEqual({});
    expect(record?.metadata.refund_allocation_unresolved).toBeUndefined();
  });

  test('captures the failing sibling credit-note id when line listing fails', async () => {
    const store = createMemoryRefundStore();
    await persistChargedAssessment(store);
    const failing = creditNote({
      id: 'cn_failing_sibling',
      lines: [creditNoteLine('cnli_failing_sibling', PRODUCT_LINE_ID, 2_000)],
      hasMore: true,
    });
    const current = creditNote({
      id: 'cn_current_ok',
      lines: [creditNoteLine('cnli_current_ok', PRODUCT_LINE_ID, 500)],
    });
    const stripe = createStripeMock({
      creditNotes: [failing, current],
    });
    stripe.creditNotes.listLineItems.mockImplementation(async (id: string) => {
      if (id === failing.id) throw new Error('stripe unavailable');
      return { data: current.lines.data, has_more: false };
    });
    const captureException = jest.fn();

    await expect(
      observeServiceFeeCreditNote({
        store,
        creditNote: current,
        stripe,
        deps: {
          captureException: captureException as unknown as NonNullable<
            ServiceFeeRefundObservationDependencies['captureException']
          >,
        },
      })
    ).rejects.toBeInstanceOf(ServiceFeeObservationNotReadyError);

    expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: { source: 'service_fee_pre_settlement_credit_note_observation' },
      extra: {
        assessmentKey: ASSESSMENT_KEY,
        invoiceId: INVOICE_ID,
        creditNoteId: failing.id,
      },
    });
  });

  test('accumulates known credit-note line allocations across notes without drift', async () => {
    const store = createMemoryRefundStore();
    await persistSettledAssessment(store);
    const first = creditNote({
      id: 'cn_a',
      lines: [
        creditNoteLine('cnli_a_product', PRODUCT_LINE_ID, 2_000),
        creditNoteLine('cnli_a_fee', FEE_LINE_ID, 100),
      ],
    });
    const second = creditNote({
      id: 'cn_b',
      lines: [
        creditNoteLine('cnli_b_product', PRODUCT_LINE_ID, 8_000),
        creditNoteLine('cnli_b_fee', FEE_LINE_ID, 400),
      ],
    });
    const stripe = createStripeMock({
      creditNotes: [first, second],
      invoiceLines: [
        invoiceLine(PRODUCT_LINE_ID, 10_000, false),
        invoiceLine(FEE_LINE_ID, 500, true),
      ],
    });

    await observeServiceFeeCreditNote({ store, creditNote: first, stripe });
    const afterSecond = await observeServiceFeeCreditNote({ store, creditNote: second, stripe });
    expect(afterSecond.assessment).toMatchObject({
      refundedProductMinor: 10_000,
      refundedFeeMinor: 500,
      outcome: 'charged',
    });

    const retry = await observeServiceFeeCreditNote({
      store,
      creditNote: second,
      stripe,
    });
    expect(retry.assessment).toMatchObject({
      refundedProductMinor: 10_000,
      refundedFeeMinor: 500,
    });
  });

  test('short-circuits invoice line lookups when no non-void credit notes exist', async () => {
    const withoutNotesStore = createMemoryRefundStore();
    await persistSettledAssessment(withoutNotesStore);
    const withoutNotesStripe = createStripeMock({ creditNotes: [] });
    const withoutNotesSendAlert = jest.fn(
      async (_input: UnresolvedServiceFeeRefundAllocationAlertInput) => undefined
    );

    const withoutNotes = await observeServiceFeeChargeRefunded({
      store: withoutNotesStore,
      charge: charge({
        amount_refunded: 2_000,
        refunds: { data: [refund({ id: 're_no_notes', amount: 2_000 })], has_more: false },
      }),
      stripe: withoutNotesStripe,
      deps: { sendAlert: withoutNotesSendAlert },
    });

    expect(withoutNotes.status).toBe('unresolved');
    expect(withoutNotesStripe.creditNotes.list).toHaveBeenCalledTimes(1);
    expect(withoutNotesStripe.invoices.listLineItems).not.toHaveBeenCalled();
    expect(withoutNotesStripe.creditNotes.listLineItems).not.toHaveBeenCalled();

    const voidNoteStore = createMemoryRefundStore();
    await persistSettledAssessment(voidNoteStore);
    const voidNote = creditNote({ id: 'cn_void_only', status: 'void', lines: [] });
    const voidNoteStripe = createStripeMock({ creditNotes: [voidNote] });
    const voidNoteSendAlert = jest.fn(
      async (_input: UnresolvedServiceFeeRefundAllocationAlertInput) => undefined
    );

    const voidNoteResult = await observeServiceFeeChargeRefunded({
      store: voidNoteStore,
      charge: charge({
        amount_refunded: 2_000,
        refunds: { data: [refund({ id: 're_void_note', amount: 2_000 })], has_more: false },
      }),
      stripe: voidNoteStripe,
      deps: { sendAlert: voidNoteSendAlert },
    });

    expect(voidNoteResult.status).toBe('unresolved');
    expect(voidNoteStripe.invoices.listLineItems).not.toHaveBeenCalled();
    expect(voidNoteStripe.creditNotes.listLineItems).not.toHaveBeenCalled();
  });

  test('runs independent credit-note and invoice line Stripe lookups concurrently', async () => {
    const store = createMemoryRefundStore();
    await persistSettledAssessment(store);
    const firstNote = creditNote({ id: 'cn_parallel_a', lines: [], hasMore: true });
    const secondNote = creditNote({ id: 'cn_parallel_b', lines: [], hasMore: true });
    const creditListStarted = deferred<void>();
    const creditListGate = deferred<ServiceFeeRefundPage<ServiceFeeCreditNoteObservation>>();
    const invoiceLinesStarted = deferred<void>();
    const invoiceLinesGate = deferred<ServiceFeeRefundPage<Stripe.InvoiceLineItem>>();
    const firstNoteLinesStarted = deferred<void>();
    const firstNoteLinesGate = deferred<ServiceFeeRefundPage<Stripe.CreditNoteLineItem>>();
    const secondNoteLinesStarted = deferred<void>();
    const secondNoteLinesGate = deferred<ServiceFeeRefundPage<Stripe.CreditNoteLineItem>>();

    const listCreditNotes = jest.fn(async () => {
      creditListStarted.resolve(undefined);
      return creditListGate.promise;
    });
    const listCreditNoteLines = jest.fn(
      async (id: string, _params?: { limit?: number; starting_after?: string }) => {
        if (id === firstNote.id) {
          firstNoteLinesStarted.resolve(undefined);
          return firstNoteLinesGate.promise;
        }
        if (id === secondNote.id) {
          secondNoteLinesStarted.resolve(undefined);
          return secondNoteLinesGate.promise;
        }
        throw new Error(`unexpected credit note ${id}`);
      }
    );
    const listInvoiceLines = jest.fn(async () => {
      invoiceLinesStarted.resolve(undefined);
      return invoiceLinesGate.promise;
    });
    const stripe: ServiceFeeRefundStripeClient = {
      refunds: { list: jest.fn(async () => ({ data: [], has_more: false })) },
      creditNotes: { list: listCreditNotes, listLineItems: listCreditNoteLines },
      invoices: { listLineItems: listInvoiceLines },
    };

    const observation = observeServiceFeeCreditNote({
      store,
      creditNote: firstNote,
      stripe,
    });

    await creditListStarted.promise;
    await flushAsyncWork();
    expect(listInvoiceLines).toHaveBeenCalledTimes(1);

    creditListGate.resolve({ data: [firstNote, secondNote], has_more: false });
    await firstNoteLinesStarted.promise;
    await secondNoteLinesStarted.promise;
    await flushAsyncWork();
    expect(listCreditNoteLines).toHaveBeenCalledTimes(2);
    expect(listCreditNoteLines).toHaveBeenCalledWith(firstNote.id, { limit: 100 });
    expect(listCreditNoteLines).toHaveBeenCalledWith(secondNote.id, { limit: 100 });

    invoiceLinesGate.resolve({
      data: [invoiceLine(PRODUCT_LINE_ID, 10_000, false), invoiceLine(FEE_LINE_ID, 500, true)],
      has_more: false,
    });
    firstNoteLinesGate.resolve({
      data: [
        creditNoteLine('cnli_parallel_p1', PRODUCT_LINE_ID, 2_000),
        creditNoteLine('cnli_parallel_f1', FEE_LINE_ID, 100),
      ],
      has_more: false,
    });
    secondNoteLinesGate.resolve({
      data: [
        creditNoteLine('cnli_parallel_p2', PRODUCT_LINE_ID, 3_000),
        creditNoteLine('cnli_parallel_f2', FEE_LINE_ID, 150),
      ],
      has_more: false,
    });

    const result = await observation;
    expect(result.status).toBe('allocated');
    expect(result.assessment).toMatchObject({
      refundedProductMinor: 5_000,
      refundedFeeMinor: 250,
    });
  });
});

describe('isServiceFeeOnlyRefundedCharge', () => {
  const feeOnly = (id: string, feeMinor: number, overrides: Partial<Stripe.Refund> = {}) =>
    refund({
      id,
      amount: feeMinor,
      metadata: buildServiceFeeRefundAllocationMetadata({ productMinor: 0, feeMinor }),
      ...overrides,
    });
  const feeCharge = { id: CHARGE_ID, amount: 10_500, amount_refunded: 150 };

  test('is true when every live refund returns only its stated fee within the charged fee', async () => {
    const stripe = createStripeMock({
      refundPages: [
        { data: [feeOnly('re_fee_1', 100)], has_more: true },
        {
          data: [
            feeOnly('re_fee_2', 50),
            refund({ id: 're_failed', amount: 900, status: 'failed' }),
          ],
          has_more: false,
        },
      ],
    });

    await expect(
      isServiceFeeOnlyRefundedCharge({ charge: feeCharge, chargedFeeMinor: 500, stripe })
    ).resolves.toBe(true);
    expect(stripe.refunds.list).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['a refund without allocation metadata', refund({ id: 're_plain', amount: 100 })],
    [
      'a refund that returns product',
      refund({
        id: 're_product',
        amount: 2_100,
        metadata: buildServiceFeeRefundAllocationMetadata({ productMinor: 2_000, feeMinor: 100 }),
      }),
    ],
    [
      'a refund larger than the fee its metadata claims',
      feeOnly('re_spoofed', 100, { amount: 10_000 }),
    ],
    [
      'an unfinished product refund',
      refund({ id: 're_requires_action', amount: 2_000, status: 'requires_action' }),
    ],
  ])('is false with %s', async (_label, other) => {
    const stripe = createStripeMock({
      refundPages: [{ data: [feeOnly('re_fee', 100), other], has_more: false }],
    });

    await expect(
      isServiceFeeOnlyRefundedCharge({ charge: feeCharge, chargedFeeMinor: 500, stripe })
    ).resolves.toBe(false);
  });

  test('is false when fee refunds exceed the charged fee', async () => {
    const stripe = createStripeMock({
      refundPages: [
        { data: [feeOnly('re_fee_1', 300), feeOnly('re_fee_2', 300)], has_more: false },
      ],
    });

    await expect(
      isServiceFeeOnlyRefundedCharge({ charge: feeCharge, chargedFeeMinor: 500, stripe })
    ).resolves.toBe(false);
  });

  test('is true when the charge reports more refunded than the listed fee-only refunds', async () => {
    const stripe = createStripeMock({
      refundPages: [{ data: [feeOnly('re_fee', 100)], has_more: false }],
    });

    await expect(
      isServiceFeeOnlyRefundedCharge({
        charge: { ...feeCharge, amount_refunded: 200 },
        chargedFeeMinor: 500,
        stripe,
      })
    ).resolves.toBe(true);
  });

  test('is false for a fully refunded charge or no charged fee, without listing refunds', async () => {
    const stripe = createStripeMock({
      refundPages: [{ data: [feeOnly('re_fee', 100)], has_more: false }],
    });

    await expect(
      isServiceFeeOnlyRefundedCharge({
        charge: { ...feeCharge, amount_refunded: feeCharge.amount },
        chargedFeeMinor: 500,
        stripe,
      })
    ).resolves.toBe(false);
    await expect(
      isServiceFeeOnlyRefundedCharge({ charge: feeCharge, chargedFeeMinor: 0, stripe })
    ).resolves.toBe(false);
    expect(stripe.refunds.list).not.toHaveBeenCalled();
  });

  test('is false when the charge has no live refunds', async () => {
    const stripe = createStripeMock({ refundPages: [{ data: [], has_more: false }] });

    await expect(
      isServiceFeeOnlyRefundedCharge({ charge: feeCharge, chargedFeeMinor: 500, stripe })
    ).resolves.toBe(false);
  });

  test('does not throw ServiceFeeObservationNotReadyError for an unsettled pre_activation assessment', async () => {
    const store = createMemoryRefundStore();
    await store.insert({
      assessmentKey: 'invoice:in_pre_act_unsettled',
      version: '2026-11-01-v1',
      flow: 'personal_kilo_pass',
      outcome: 'pre_activation',
      currency: 'usd',
      kiloUserId: 'user_1',
      organizationId: null,
      stripeCustomerId: 'cus_1',
      stripeCheckoutSessionId: null,
      stripeInvoiceId: 'in_pre_act_unsettled',
      stripePaymentIntentId: null,
      stripeChargeId: null,
      stripeFeePriceId: null,
      stripeCheckoutFeeLineItemId: null,
      stripeInvoiceFeeItemId: null,
      stripeInvoiceFeeLineItemId: null,
      eligibilityCreatedAt: '2026-12-22T00:00:00.000Z',
      eligibleSubtotalMinor: 4900,
      expectedFeeMinor: 0,
      chargedFeeMinor: 0,
      grossPaidMinor: 0,
      settledProductMinor: 0,
      settledAt: null,
      refundedProductMinor: 0,
      refundedFeeMinor: 0,
      refundedGrossMinor: 0,
      disputedFeeMinor: 0,
      exemptionId: null,
      failureCode: null,
      metadata: {},
      createdAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:00:00.000Z',
    });

    const result = await observeServiceFeeChargeRefunded({
      store,
      charge: {
        id: 'ch_pre_act_unsettled',
        amount: 4900,
        amount_refunded: 100,
        invoice: 'in_pre_act_unsettled',
      },
    });

    expect(result.status).toBe('ignored');
    expect(result.refundedGrossMinor).toBe(100);
    expect(result.assessment?.refundedGrossMinor).toBe(100);
  });

  test('settled charge refund retries keep the larger persisted gross', async () => {
    const store = createMemoryRefundStore();
    await persistSettledAssessment(store);
    await store.update(ASSESSMENT_KEY, { refundedGrossMinor: 3_000 });

    const result = await observeServiceFeeChargeRefunded({
      store,
      charge: charge({
        amount_refunded: 2_000,
        refunds: { data: [], has_more: false },
      }),
      deps: { sendAlert: jest.fn(async () => undefined) },
    });

    expect(result.status).toBe('unresolved');
    expect(result.assessment?.refundedGrossMinor).toBe(3_000);
  });

  test('pre-settlement credit-note overlap survives delayed complete updates and missing refund amounts', async () => {
    const store = createMemoryRefundStore();
    await persistChargedAssessment(store);
    await expect(
      observeServiceFeeChargeRefunded({
        store,
        charge: charge({
          amount_refunded: 2_000,
          refunds: { data: [], has_more: false },
        }),
      })
    ).rejects.toBeInstanceOf(ServiceFeeObservationNotReadyError);

    const note = creditNote({
      id: 'cn_overlap',
      lines: [creditNoteLine('cnli_overlap', PRODUCT_LINE_ID, 2_000)],
    });
    const noteWithLinkedRefund = {
      ...note,
      refunds: [{ amount_refunded: undefined }],
    };
    await expect(
      observeServiceFeeCreditNote({ store, creditNote: noteWithLinkedRefund })
    ).rejects.toBeInstanceOf(ServiceFeeObservationNotReadyError);
    let record = await store.findByAssessmentKey(ASSESSMENT_KEY);
    expect(record?.metadata.pre_settlement_credit_note_refunds?.cn_overlap).toMatchObject({
      grossMinor: 2_000,
      productMinor: 2_000,
      chargeRefundedMinor: 2_000,
    });

    await expect(observeServiceFeeCreditNote({ store, creditNote: note })).rejects.toBeInstanceOf(
      ServiceFeeObservationNotReadyError
    );
    record = await store.findByAssessmentKey(ASSESSMENT_KEY);
    expect(record?.metadata.pre_settlement_credit_note_refunds?.cn_overlap).toMatchObject({
      grossMinor: 2_000,
      productMinor: 2_000,
      chargeRefundedMinor: 2_000,
    });

    const result = await settleTrustedAutoTopUpInvoice({
      invoice: {
        id: INVOICE_ID,
        amount_paid: 10_500,
        created: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
        metadata: {
          serviceFeeAssessmentKey: ASSESSMENT_KEY,
          serviceFeePrincipalMinor: '10000',
        },
        status_transitions: {
          finalized_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          marked_uncollectible_at: null,
          paid_at: SERVICE_FEE_ACTIVATION_UNIX_SECONDS,
          voided_at: null,
        },
        customer: 'cus_1',
      },
      chargeId: CHARGE_ID,
      kiloUserId: 'user_1',
      flow: 'personal_auto_top_up',
      deps: { store },
    });
    expect(result).toMatchObject({
      shouldCredit: true,
      principalMinor: 8_000,
      chargedFeeMinor: 500,
      grossPaidMinor: 10_500,
    });
  });

  test('authoritative credit-note list preserves ledger entries committed after its snapshot', async () => {
    const store = createMemoryRefundStore();
    await persistChargedAssessment(store);
    const first = creditNote({
      id: 'cn_committed_first',
      lines: [creditNoteLine('cnli_committed_first', PRODUCT_LINE_ID, 2_000)],
    });
    await expect(observeServiceFeeCreditNote({ store, creditNote: first })).rejects.toBeInstanceOf(
      ServiceFeeObservationNotReadyError
    );

    const second = creditNote({
      id: 'cn_snapshot_second',
      lines: [creditNoteLine('cnli_snapshot_second', PRODUCT_LINE_ID, 3_000)],
    });
    const stripe = createStripeMock({ creditNotes: [second] });
    await expect(
      observeServiceFeeCreditNote({ store, creditNote: second, stripe })
    ).rejects.toBeInstanceOf(ServiceFeeObservationNotReadyError);

    const record = await store.findByAssessmentKey(ASSESSMENT_KEY);
    expect(record?.metadata.pre_settlement_credit_note_refunds).toMatchObject({
      cn_committed_first: {
        grossMinor: 2_000,
        productMinor: 2_000,
        feeMinor: 0,
        complete: true,
      },
      cn_snapshot_second: {
        grossMinor: 3_000,
        productMinor: 3_000,
        feeMinor: 0,
        complete: true,
      },
    });
  });
});
