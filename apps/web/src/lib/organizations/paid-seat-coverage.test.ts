import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { setImmediate } from 'node:timers/promises';
import type Stripe from 'stripe';
import { eq } from 'drizzle-orm';
import {
  organization_paid_seat_coverage,
  organization_seats_purchases,
  organizations,
} from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  SEAT_PRICE_IDS,
  SEAT_PRODUCT_IDS,
} from '@kilocode/web-shared/lib/organizations/stripe-seat-line-items';
import { getInvoiceSubscriptionId } from '@kilocode/web-shared/lib/organizations/paid-seat-coverage';
import {
  SERVICE_FEE_METADATA_TYPE,
  SERVICE_FEE_VERSION,
} from '@kilocode/web-shared/lib/service-fees/constants';
import { buildServiceFeeRefundAllocationMetadata } from '@kilocode/web-shared/lib/service-fees/refund-allocation';
import type * as utilsServerModule from '@kilocode/web-shared/lib/utils.server';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  PAID_SEAT_COVERAGE_FAILURE_EVENT,
  handlePaidSeatCoverageChargeRefundEvent,
  handlePaidSeatCoverageCreditNoteEvent,
  handlePaidSeatCoverageDisputeEvent,
  handlePaidSeatCoverageInvoiceEvent,
  reconcilePaidSeatCoverageForBackfill,
  syncPaidSeatCoverageForInvoice,
  syncPaidSeatCoverageForSubscription,
} from '@/lib/organizations/paid-seat-coverage';
import { runPaidSeatCoverageBackfill } from '@/lib/organizations/paid-seat-coverage-backfill';

jest.mock('@kilocode/web-shared/lib/utils.server', () => {
  const actual = jest.requireActual<typeof utilsServerModule>(
    '@kilocode/web-shared/lib/utils.server'
  );
  return { ...actual, logExceptInTest: jest.fn() };
});

const seatProductId = [...SEAT_PRODUCT_IDS][0]!;
const seatPriceId = [...SEAT_PRICE_IDS][0]!;
const NOW = new Date('2026-06-15T12:00:00.000Z');
const PERIOD_START = Math.floor(NOW.getTime() / 1000) - 10 * 24 * 3600;
const PERIOD_END = Math.floor(NOW.getTime() / 1000) + 20 * 24 * 3600;
const STALE_VERSION = 1_800_000_000;
const NEWER_VERSION = 1_800_000_100;
const PASS_PRICE_ID = 'price_kilo_pass_test';
const PASS_PRODUCT_ID = 'prod_kilo_pass_test';

type FakeStripeState = {
  invoices: Map<string, Stripe.Invoice>;
  subscriptions: Map<string, Stripe.Subscription>;
  refunds: Map<string, Stripe.Refund[]>;
  disputes: Map<string, Stripe.Dispute[]>;
  creditNotes: Map<string, Stripe.CreditNote[]>;
  charges: Map<string, Stripe.Charge>;
  invoicePayments: Stripe.InvoicePayment[];
  paymentIntents: Map<string, Stripe.PaymentIntent>;
};

function listResponse<T>(data: T[]) {
  return { object: 'list', data, has_more: false, url: '/v1/test' } as unknown as Stripe.ApiList<T>;
}

function createFakeStripe() {
  const state: FakeStripeState = {
    invoices: new Map(),
    subscriptions: new Map(),
    refunds: new Map(),
    disputes: new Map(),
    creditNotes: new Map(),
    charges: new Map(),
    invoicePayments: [],
    paymentIntents: new Map(),
  };

  const stripe = {
    invoices: {
      retrieve: jest.fn(async (id: string) => {
        const invoice = state.invoices.get(id);
        if (!invoice) throw new Error(`Invoice not found: ${id}`);
        return invoice;
      }),
      listLineItems: jest.fn(async (id: string) => {
        return listResponse(state.invoices.get(id)?.lines?.data ?? []);
      }),
      list: jest.fn(
        async (params: { subscription?: string; status?: string; limit?: number } = {}) => {
          const invoices = [...state.invoices.values()].filter(invoice => {
            const subscriptionId = getInvoiceSubscriptionId(invoice);
            if (params.subscription && subscriptionId !== params.subscription) return false;
            if (params.status && invoice.status !== params.status) return false;
            return true;
          });
          return listResponse(invoices);
        }
      ),
    },
    invoicePayments: {
      list: jest.fn(
        async (
          params: {
            invoice?: string;
            status?: string;
            payment?: { type?: string; payment_intent?: string };
          } = {}
        ) => {
          if (params.payment?.payment_intent) {
            return listResponse(
              state.invoicePayments.filter(payment => {
                const details = payment.payment;
                if (!details || details.type !== 'payment_intent') return false;
                const reference = details.payment_intent;
                const id = typeof reference === 'string' ? reference : reference?.id;
                return id === params.payment?.payment_intent;
              })
            );
          }
          if (params.invoice) {
            const invoice = state.invoices.get(params.invoice);
            const embedded = (invoice?.payments?.data ?? []) as Stripe.InvoicePayment[];
            return listResponse(
              embedded.filter(payment => !params.status || payment.status === params.status)
            );
          }
          return listResponse(state.invoicePayments);
        }
      ),
    },
    subscriptions: {
      retrieve: jest.fn(async (id: string) => {
        const subscription = state.subscriptions.get(id);
        if (!subscription) throw new Error(`Subscription not found: ${id}`);
        return subscription;
      }),
    },
    charges: {
      retrieve: jest.fn(async (id: string) => {
        const charge = state.charges.get(id);
        if (!charge) throw new Error(`Charge not found: ${id}`);
        return charge;
      }),
    },
    paymentIntents: {
      retrieve: jest.fn(async (id: string) => {
        const intent = state.paymentIntents.get(id);
        if (!intent) throw new Error(`PaymentIntent not found: ${id}`);
        return intent;
      }),
    },
    refunds: {
      list: jest.fn(async (params: { charge?: string } = {}) =>
        listResponse(state.refunds.get(params.charge ?? '') ?? [])
      ),
    },
    disputes: {
      list: jest.fn(async (params: { charge?: string } = {}) =>
        listResponse(state.disputes.get(params.charge ?? '') ?? [])
      ),
    },
    creditNotes: {
      list: jest.fn(async (params: { invoice?: string } = {}) =>
        listResponse(state.creditNotes.get(params.invoice ?? '') ?? [])
      ),
      listLineItems: jest.fn(async (id: string) => {
        for (const notes of state.creditNotes.values()) {
          const note = notes.find(candidate => candidate.id === id);
          if (note) return listResponse(note.lines?.data ?? []);
        }
        return listResponse([]);
      }),
    },
  } as unknown as Stripe;

  return { stripe, state };
}

function invoiceLine(params: {
  id: string;
  amount: number;
  quantity?: number;
  priceId?: string;
  productId?: string;
  discountAmount?: number;
  period?: { start: number; end: number };
  metadata?: Stripe.Metadata;
}): Stripe.InvoiceLineItem {
  return {
    id: params.id,
    object: 'line_item',
    amount: params.amount,
    currency: 'usd',
    description: null,
    discount_amounts: params.discountAmount
      ? [{ amount: params.discountAmount, discount: 'di_line' }]
      : [],
    discountable: true,
    discounts: [],
    invoice: 'in_test',
    livemode: false,
    metadata: params.metadata ?? {},
    parent: null,
    period: params.period ?? { start: PERIOD_START, end: PERIOD_END },
    pretax_credit_amounts: [],
    pricing: {
      type: 'price_details',
      price_details: {
        price: params.priceId ?? 'price_addon',
        product: params.productId ?? 'prod_addon',
      },
      unit_amount_decimal: null,
    },
    quantity: params.quantity ?? 1,
    subtotal: params.amount,
    subscription: null,
    taxes: null,
  } as unknown as Stripe.InvoiceLineItem;
}

function paidSeatLine(
  overrides: {
    id?: string;
    amount?: number;
    quantity?: number;
    discountAmount?: number;
    period?: { start: number; end: number };
  } = {}
) {
  return invoiceLine({
    id: overrides.id ?? 'il_seat',
    amount: overrides.amount ?? 4_900,
    quantity: overrides.quantity ?? 5,
    priceId: seatPriceId,
    productId: seatProductId,
    discountAmount: overrides.discountAmount,
    period: overrides.period,
  });
}

function passAddOnLine(amount = 2_000): Stripe.InvoiceLineItem {
  return invoiceLine({
    id: 'il_pass',
    amount,
    priceId: PASS_PRICE_ID,
    productId: PASS_PRODUCT_ID,
  });
}

function serviceFeeLine(amount = 500): Stripe.InvoiceLineItem {
  return invoiceLine({
    id: 'il_service_fee',
    amount,
    priceId: 'price_service_fee_test',
    productId: 'prod_service_fee_test',
    metadata: {
      type: SERVICE_FEE_METADATA_TYPE,
      serviceFeeVersion: SERVICE_FEE_VERSION,
      serviceFeeAssessmentKey: 'invoice:test_fee',
    },
  });
}

function invoicePayment(id: string, chargeId: string): Stripe.InvoicePayment {
  return {
    id: `inpay_${id}`,
    object: 'invoice_payment',
    status: 'paid',
    invoice: id,
    payment: { type: 'charge', charge: chargeId },
  } as unknown as Stripe.InvoicePayment;
}

function buildInvoice(params: {
  id: string;
  subscriptionId: string;
  organizationId?: string;
  chargeId?: string;
  paymentList?: Stripe.InvoicePayment[];
  lines?: Stripe.InvoiceLineItem[];
  amountPaid?: number;
  status?: Stripe.Invoice['status'];
  periodStart?: number;
  periodEnd?: number;
  metadataType?: string;
}): Stripe.Invoice {
  const paymentsData =
    params.paymentList ?? (params.chargeId ? [invoicePayment(params.id, params.chargeId)] : []);

  return {
    id: params.id,
    object: 'invoice',
    amount_paid: params.amountPaid ?? 4_900,
    currency: 'usd',
    created: PERIOD_START,
    period_start: params.periodStart ?? PERIOD_START,
    period_end: params.periodEnd ?? PERIOD_END,
    status: params.status ?? 'paid',
    metadata: {},
    lines: listResponse(params.lines ?? [paidSeatLine()]),
    payments: listResponse(paymentsData),
    parent: {
      type: 'subscription_details',
      quote_details: null,
      subscription_details: {
        subscription: params.subscriptionId,
        metadata: {
          type: params.metadataType ?? 'seats',
          organizationId: params.organizationId ?? 'org_placeholder',
        },
      },
    },
  } as unknown as Stripe.Invoice;
}

function buildSubscription(params: {
  id: string;
  organizationId: string;
  status?: Stripe.Subscription['status'];
  endedAt?: number | null;
  latestInvoice?: string | null;
  metadataType?: string;
}): Stripe.Subscription {
  return {
    id: params.id,
    object: 'subscription',
    status: params.status ?? 'active',
    ended_at: params.endedAt ?? null,
    latest_invoice: params.latestInvoice ?? null,
    metadata: {
      type: params.metadataType ?? 'seats',
      organizationId: params.organizationId,
    },
  } as unknown as Stripe.Subscription;
}

function buildRefund(
  id: string,
  amount: number,
  overrides: Partial<Stripe.Refund> = {}
): Stripe.Refund {
  return {
    id,
    object: 'refund',
    amount,
    status: 'succeeded',
    ...overrides,
  } as unknown as Stripe.Refund;
}

function buildFeeOnlyRefund(id: string, feeMinor: number): Stripe.Refund {
  return buildRefund(id, feeMinor, {
    metadata: buildServiceFeeRefundAllocationMetadata({ productMinor: 0, feeMinor }),
  });
}

function buildCharge(id: string, amount: number, amountRefunded: number): Stripe.Charge {
  return {
    id,
    object: 'charge',
    amount,
    amount_refunded: amountRefunded,
  } as unknown as Stripe.Charge;
}

function buildDispute(
  id: string,
  amount: number,
  status: Stripe.Dispute['status'],
  chargeId = 'ch_seat',
  balanceTransactions: Array<{ amount?: number; net?: number }> = []
): Stripe.Dispute {
  return {
    id,
    object: 'dispute',
    amount,
    status,
    charge: chargeId,
    balance_transactions: balanceTransactions,
  } as unknown as Stripe.Dispute;
}

function buildCreditNote(params: {
  id: string;
  invoiceId: string;
  amount: number;
  type?: string;
  prePaymentAmount?: number;
  postPaymentAmount?: number;
  lines: Array<{
    amount: number;
    invoice_line_item?: string;
    discount_amount?: number;
  }>;
  refunds?: Array<{ refund: string; amount_refunded?: number }>;
  status?: string;
}): Stripe.CreditNote {
  return {
    id: params.id,
    object: 'credit_note',
    status: params.status ?? 'issued',
    type: params.type ?? 'post_payment',
    amount: params.amount,
    pre_payment_amount: params.prePaymentAmount ?? 0,
    post_payment_amount: params.postPaymentAmount ?? params.amount,
    invoice: params.invoiceId,
    refunds: params.refunds ?? [],
    lines: listResponse(params.lines),
  } as unknown as Stripe.CreditNote;
}

async function createTestOrganization(name: string): Promise<string> {
  const organization = await createOrganization(name);
  return organization.id;
}

async function insertActivePurchase(params: {
  organizationId: string;
  subscriptionStripeId: string;
  status?: string;
  createdAt?: string;
}) {
  await db.insert(organization_seats_purchases).values({
    organization_id: params.organizationId,
    subscription_stripe_id: params.subscriptionStripeId,
    seat_count: 5,
    amount_usd: 49,
    starts_at: new Date(PERIOD_START * 1000).toISOString(),
    expires_at: new Date(PERIOD_END * 1000).toISOString(),
    subscription_status: params.status ?? 'active',
    created_at: params.createdAt,
  });
}

function coverageRows(organizationId: string) {
  return db
    .select()
    .from(organization_paid_seat_coverage)
    .where(eq(organization_paid_seat_coverage.organization_id, organizationId));
}

async function setupMixedSeatFeeInvoice(params: {
  refunds: Stripe.Refund[];
  chargeAmountRefunded: number;
  insertPurchase?: boolean;
}) {
  const organizationId = await createTestOrganization('Mixed seat fee organization');
  const subscriptionId = 'sub_mixed_seat_fee';
  const invoiceId = 'in_mixed_seat_fee';
  const chargeId = 'ch_mixed_seat_fee';
  const seatAmount = 10_000;
  const feeMinor = 500;
  if (params.insertPurchase) {
    await insertActivePurchase({ organizationId, subscriptionStripeId: subscriptionId });
  }
  const { stripe, state } = createFakeStripe();
  state.subscriptions.set(
    subscriptionId,
    buildSubscription({ id: subscriptionId, organizationId, latestInvoice: invoiceId })
  );
  state.invoices.set(
    invoiceId,
    buildInvoice({
      id: invoiceId,
      subscriptionId,
      organizationId,
      chargeId,
      lines: [
        paidSeatLine({ id: 'il_mixed_seat', amount: seatAmount, quantity: 5 }),
        serviceFeeLine(feeMinor),
      ],
      amountPaid: seatAmount + feeMinor,
    })
  );
  state.charges.set(
    chargeId,
    buildCharge(chargeId, seatAmount + feeMinor, params.chargeAmountRefunded)
  );
  state.refunds.set(chargeId, params.refunds);
  return {
    organizationId,
    subscriptionId,
    invoiceId,
    chargeId,
    seatAmount,
    feeMinor,
    invoice: state.invoices.get(invoiceId)!,
    stripe,
    state,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createConcurrencyTracker() {
  const state = { inFlight: 0, max: 0 };
  async function track<T>(work: () => Promise<T>): Promise<T> {
    state.inFlight += 1;
    state.max = Math.max(state.max, state.inFlight);
    try {
      await setImmediate();
      return await work();
    } finally {
      state.inFlight -= 1;
    }
  }
  return { state, track };
}

function logMock() {
  return logExceptInTest as unknown as {
    mockClear(): void;
    mock: { calls: unknown[][] };
  };
}

function trackActiveTransactions() {
  let active = 0;
  const database = db as unknown as {
    transaction: (...args: unknown[]) => unknown;
  };
  const originalTransaction = database.transaction;
  database.transaction = async (...args: unknown[]) => {
    active += 1;
    try {
      return await originalTransaction.apply(database, args);
    } finally {
      active -= 1;
    }
  };
  return {
    active: () => active,
    restore: () => {
      database.transaction = originalTransaction;
    },
  };
}

describe('paid seat coverage projection', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    logMock().mockClear();
  });

  afterEach(async () => {
    await cleanupDbForTest();
  });

  test('records authoritative paid seat coverage for recognized seat lines', async () => {
    const organizationId = await createTestOrganization('Paid seat organization');
    const subscriptionId = 'sub_seat_active';
    const invoiceId = 'in_seat_active';
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId })
    );
    state.invoices.set(
      invoiceId,
      buildInvoice({
        id: invoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_seat',
        lines: [
          paidSeatLine({ id: 'il_seat_1', amount: 2_900, quantity: 2 }),
          paidSeatLine({ id: 'il_seat_2', amount: 3_600, quantity: 3 }),
        ],
        amountPaid: 6_500,
      })
    );

    const row = await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });

    expect(row).toMatchObject({
      organization_id: organizationId,
      subscription_stripe_id: subscriptionId,
      invoice_stripe_id: invoiceId,
      paid_seat_quantity: 5,
      net_paid_amount_cents: 6_500,
      subscription_status: 'active',
      status: 'active',
      stripe_event_version: STALE_VERSION,
    });
    expect(new Date(row!.period_start).getTime()).toBe(PERIOD_START * 1000);
    expect(new Date(row!.period_end).getTime()).toBe(PERIOD_END * 1000);

    const replay = await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });
    expect(replay?.id).toBe(row?.id);
    expect(await coverageRows(organizationId)).toHaveLength(1);
  });

  test('uses the paid seat line service period for renewals when the invoice header ends at service start', async () => {
    const organizationId = await createTestOrganization('Service period organization');
    const subscriptionId = 'sub_seat_service_period';
    const invoiceId = 'in_seat_service_period';
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId })
    );
    state.invoices.set(
      invoiceId,
      buildInvoice({
        id: invoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_service_period',
        periodStart: PERIOD_END,
        periodEnd: PERIOD_END,
        lines: [
          paidSeatLine({
            id: 'il_renewal_seat',
            period: { start: PERIOD_END, end: PERIOD_END + 30 * 24 * 3600 },
          }),
        ],
      })
    );

    const row = await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });

    expect(row).toMatchObject({ status: 'active' });
    expect(new Date(row!.period_start).getTime()).toBe(PERIOD_END * 1000);
    expect(new Date(row!.period_end).getTime()).toBe((PERIOD_END + 30 * 24 * 3600) * 1000);
  });

  test('ignores other subscriptions and mismatched invoice subscriptions', async () => {
    const organizationId = await createTestOrganization('Other subscription organization');
    const subscriptionId = 'sub_other';
    const invoiceId = 'in_other';
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({
        id: subscriptionId,
        organizationId,
        metadataType: 'kilo-pass',
      })
    );
    state.invoices.set(
      invoiceId,
      buildInvoice({ id: invoiceId, subscriptionId, organizationId, chargeId: 'ch_other' })
    );

    expect(
      await syncPaidSeatCoverageForInvoice({
        invoiceId,
        subscriptionStripeId: subscriptionId,
        eventVersion: STALE_VERSION,
        stripe,
        now: NOW,
      })
    ).toBeNull();

    const seatSubscriptionId = 'sub_seat_mismatch';
    state.subscriptions.set(
      seatSubscriptionId,
      buildSubscription({ id: seatSubscriptionId, organizationId })
    );
    expect(
      await syncPaidSeatCoverageForInvoice({
        invoiceId,
        subscriptionStripeId: seatSubscriptionId,
        eventVersion: STALE_VERSION,
        stripe,
        now: NOW,
      })
    ).toBeNull();
    expect(await coverageRows(organizationId)).toHaveLength(0);
  });

  test('accepts mixed Kilo Pass add-on subscriptions and rejects add-on-only invoices', async () => {
    const organizationId = await createTestOrganization('Kilo Pass add-on organization');
    const subscriptionId = 'sub_kilo_pass_mixed';
    const mixedInvoiceId = 'in_kilo_pass_mixed';
    const addOnInvoiceId = 'in_kilo_pass_addon_only';
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({
        id: subscriptionId,
        organizationId,
        metadataType: 'kilo-pass-org',
        latestInvoice: mixedInvoiceId,
      })
    );
    state.invoices.set(
      mixedInvoiceId,
      buildInvoice({
        id: mixedInvoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_kilo_pass_mixed',
        lines: [paidSeatLine({ id: 'il_seat', amount: 4_900 }), passAddOnLine(2_000)],
        amountPaid: 6_900,
        metadataType: 'kilo-pass-org',
      })
    );
    state.invoices.set(
      addOnInvoiceId,
      buildInvoice({
        id: addOnInvoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_kilo_pass_addon_only',
        lines: [passAddOnLine(2_000)],
        amountPaid: 2_000,
        metadataType: 'kilo-pass-org',
      })
    );

    const mixedRow = await syncPaidSeatCoverageForInvoice({
      invoiceId: mixedInvoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });
    expect(mixedRow).toMatchObject({
      status: 'active',
      paid_seat_quantity: 5,
      net_paid_amount_cents: 4_900,
    });

    const addOnRow = await syncPaidSeatCoverageForInvoice({
      invoiceId: addOnInvoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });
    expect(addOnRow).toMatchObject({
      status: 'revoked',
      paid_seat_quantity: 0,
      net_paid_amount_cents: 0,
    });
  });

  test('resolves multiple settled payments for refunds and disputes and withholds incomplete evidence', async () => {
    const organizationId = await createTestOrganization('Multiple payments organization');
    const subscriptionId = 'sub_multi_payment';
    const invoiceId = 'in_multi_payment';
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId })
    );
    state.invoices.set(
      invoiceId,
      buildInvoice({
        id: invoiceId,
        subscriptionId,
        organizationId,
        paymentList: [
          invoicePayment(invoiceId, 'ch_multi_1'),
          invoicePayment(invoiceId, 'ch_multi_2'),
        ],
        amountPaid: 4_900,
      })
    );
    state.refunds.set('ch_multi_1', [buildRefund('re_multi_1', 2_450)]);
    state.refunds.set('ch_multi_2', [buildRefund('re_multi_2', 2_450)]);

    const row = await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });
    expect(row).toMatchObject({
      status: 'revoked',
      net_paid_amount_cents: 0,
    });

    const incompleteOrganizationId = await createTestOrganization(
      'Incomplete evidence organization'
    );
    const incompleteSubscriptionId = 'sub_incomplete_payment';
    const incompleteInvoiceId = 'in_incomplete_payment';
    state.subscriptions.set(
      incompleteSubscriptionId,
      buildSubscription({ id: incompleteSubscriptionId, organizationId: incompleteOrganizationId })
    );
    state.invoices.set(
      incompleteInvoiceId,
      buildInvoice({
        id: incompleteInvoiceId,
        subscriptionId: incompleteSubscriptionId,
        organizationId: incompleteOrganizationId,
        paymentList: [
          {
            id: 'inpay_incomplete',
            object: 'invoice_payment',
            status: 'paid',
            invoice: incompleteInvoiceId,
            payment: { type: 'payment_record', payment_record: 'pr_1' },
          } as unknown as Stripe.InvoicePayment,
        ],
        amountPaid: 4_900,
      })
    );

    expect(
      await syncPaidSeatCoverageForInvoice({
        invoiceId: incompleteInvoiceId,
        subscriptionStripeId: incompleteSubscriptionId,
        eventVersion: STALE_VERSION,
        stripe,
        now: NOW,
      })
    ).toMatchObject({
      status: 'revoked',
      net_paid_amount_cents: 0,
    });
  });

  test('rejects a delayed invoice.paid event after a newer revocation', async () => {
    const organizationId = await createTestOrganization('Delayed invoice organization');
    const subscriptionId = 'sub_seat_delayed';
    const invoiceId = 'in_seat_delayed';
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId })
    );
    state.invoices.set(
      invoiceId,
      buildInvoice({
        id: invoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_seat_delayed',
      })
    );

    await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });

    state.refunds.set('ch_seat_delayed', [buildRefund('re_full', 4_900)]);
    await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: NEWER_VERSION,
      stripe,
      now: NOW,
    });
    expect((await coverageRows(organizationId))[0]).toMatchObject({
      status: 'revoked',
      net_paid_amount_cents: 0,
      stripe_event_version: NEWER_VERSION,
    });

    // Simulate a delayed invoice.paid delivery whose stale view would restore active coverage.
    state.refunds.set('ch_seat_delayed', []);
    await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });
    expect((await coverageRows(organizationId))[0]).toMatchObject({
      status: 'revoked',
      net_paid_amount_cents: 0,
      stripe_event_version: NEWER_VERSION,
    });
  });

  test('renewal replaces the active coverage period with the new paid invoice', async () => {
    const organizationId = await createTestOrganization('Renewal organization');
    const subscriptionId = 'sub_seat_renewal';
    const firstInvoiceId = 'in_renewal_first';
    const secondInvoiceId = 'in_renewal_second';
    const { stripe, state } = createFakeStripe();
    const secondStart = PERIOD_END;
    const secondEnd = PERIOD_END + 30 * 24 * 3600;
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({
        id: subscriptionId,
        organizationId,
        latestInvoice: secondInvoiceId,
      })
    );
    state.invoices.set(
      firstInvoiceId,
      buildInvoice({
        id: firstInvoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_renewal_1',
      })
    );
    state.invoices.set(
      secondInvoiceId,
      buildInvoice({
        id: secondInvoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_renewal_2',
        periodStart: secondStart,
        periodEnd: secondEnd,
        lines: [
          paidSeatLine({
            id: 'il_seat_renewal',
            period: { start: secondStart, end: secondEnd },
          }),
        ],
      })
    );

    await syncPaidSeatCoverageForInvoice({
      invoiceId: firstInvoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });
    await syncPaidSeatCoverageForInvoice({
      invoiceId: secondInvoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: NEWER_VERSION,
      stripe,
      now: new Date((secondStart + 60) * 1000),
    });

    const rows = await coverageRows(organizationId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      invoice_stripe_id: secondInvoiceId,
      status: 'active',
      stripe_event_version: NEWER_VERSION,
    });
    expect(new Date(rows[0]!.period_start).getTime()).toBe(secondStart * 1000);
  });

  test('keeps the active coverage row when a renewal invoice is paid before its period starts', async () => {
    const organizationId = await createTestOrganization('Early renewal organization');
    const subscriptionId = 'sub_seat_early_renewal';
    const firstInvoiceId = 'in_early_renewal_first';
    const secondInvoiceId = 'in_early_renewal_second';
    const { stripe, state } = createFakeStripe();
    const secondStart = PERIOD_END;
    const secondEnd = PERIOD_END + 30 * 24 * 3600;
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({
        id: subscriptionId,
        organizationId,
        latestInvoice: secondInvoiceId,
      })
    );
    state.invoices.set(
      firstInvoiceId,
      buildInvoice({
        id: firstInvoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_early_renewal_1',
      })
    );
    state.invoices.set(
      secondInvoiceId,
      buildInvoice({
        id: secondInvoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_early_renewal_2',
        periodStart: secondStart,
        periodEnd: secondEnd,
        lines: [
          paidSeatLine({
            id: 'il_seat_early_renewal',
            period: { start: secondStart, end: secondEnd },
          }),
        ],
      })
    );

    await syncPaidSeatCoverageForInvoice({
      invoiceId: firstInvoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });
    await syncPaidSeatCoverageForInvoice({
      invoiceId: secondInvoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: NEWER_VERSION,
      stripe,
      now: NOW,
    });

    const rows = await coverageRows(organizationId);
    expect(rows).toHaveLength(2);
    const firstRow = rows.find(row => row.invoice_stripe_id === firstInvoiceId);
    expect(firstRow).toMatchObject({ status: 'active' });
    expect(new Date(firstRow!.period_end).getTime()).toBe(secondStart * 1000);
    expect(rows.find(row => row.invoice_stripe_id === secondInvoiceId)).toMatchObject({
      status: 'active',
      stripe_event_version: NEWER_VERSION,
    });

    await syncPaidSeatCoverageForInvoice({
      invoiceId: secondInvoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: NEWER_VERSION + 1,
      stripe,
      now: new Date((secondStart + 60) * 1000),
    });
    const rowsAfterStart = await coverageRows(organizationId);
    expect(rowsAfterStart).toHaveLength(1);
    expect(rowsAfterStart[0]).toMatchObject({
      invoice_stripe_id: secondInvoiceId,
      status: 'active',
      stripe_event_version: NEWER_VERSION + 1,
    });
  });

  test('revokes coverage for inactive subscriptions and ignores ended subscriptions without coverage', async () => {
    const organizationId = await createTestOrganization('Inactive subscription organization');
    const subscriptionId = 'sub_seat_inactive';
    const invoiceId = 'in_seat_inactive';
    const { stripe, state } = createFakeStripe();
    const subscription = buildSubscription({
      id: subscriptionId,
      organizationId,
      status: 'active',
      latestInvoice: invoiceId,
    });
    state.subscriptions.set(subscriptionId, subscription);
    state.invoices.set(
      invoiceId,
      buildInvoice({
        id: invoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_inactive',
      })
    );

    await syncPaidSeatCoverageForSubscription({
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });
    expect((await coverageRows(organizationId))[0]?.status).toBe('active');

    state.subscriptions.set(
      subscriptionId,
      buildSubscription({
        id: subscriptionId,
        organizationId,
        status: 'canceled',
        endedAt: PERIOD_START,
        latestInvoice: invoiceId,
      })
    );
    await syncPaidSeatCoverageForSubscription({
      subscriptionStripeId: subscriptionId,
      eventVersion: NEWER_VERSION,
      stripe,
      now: NOW,
    });
    expect((await coverageRows(organizationId))[0]).toMatchObject({
      status: 'revoked',
      subscription_status: 'canceled',
    });

    const otherOrganizationId = await createTestOrganization('Ended subscription organization');
    const endedSubscriptionId = 'sub_ended_only';
    state.subscriptions.set(
      endedSubscriptionId,
      buildSubscription({
        id: endedSubscriptionId,
        organizationId: otherOrganizationId,
        status: 'canceled',
        endedAt: PERIOD_START,
      })
    );
    await syncPaidSeatCoverageForSubscription({
      subscriptionStripeId: endedSubscriptionId,
      eventVersion: NEWER_VERSION,
      stripe,
      now: NOW,
    });
    expect(await coverageRows(otherOrganizationId)).toHaveLength(0);
  });

  test('open dispute and withdrawn funds revoke coverage while a won dispute restores authoritative paid state', async () => {
    const organizationId = await createTestOrganization('Dispute organization');
    const subscriptionId = 'sub_seat_dispute';
    const invoiceId = 'in_seat_dispute';
    const chargeId = 'ch_seat_dispute';
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId, latestInvoice: invoiceId })
    );
    state.invoices.set(
      invoiceId,
      buildInvoice({
        id: invoiceId,
        subscriptionId,
        organizationId,
        chargeId,
      })
    );

    await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });

    state.disputes.set(chargeId, [buildDispute('dp_open', 4_900, 'under_review', chargeId)]);
    await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: 1_800_000_200,
      stripe,
      now: NOW,
    });
    expect((await coverageRows(organizationId))[0]).toMatchObject({
      status: 'revoked',
      net_paid_amount_cents: 0,
    });

    state.disputes.set(chargeId, [
      buildDispute('dp_open', 4_900, 'won', chargeId, [{ amount: -4_900 }]),
    ]);
    await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: 1_800_000_300,
      stripe,
      now: NOW,
    });
    expect((await coverageRows(organizationId))[0]).toMatchObject({
      status: 'revoked',
      net_paid_amount_cents: 0,
    });

    state.disputes.set(chargeId, [
      buildDispute('dp_open', 4_900, 'won', chargeId, [{ amount: -4_900 }, { amount: 4_900 }]),
    ]);
    await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: 1_800_000_350,
      stripe,
      now: NOW,
    });
    expect((await coverageRows(organizationId))[0]).toMatchObject({
      status: 'active',
      net_paid_amount_cents: 4_900,
    });

    state.invoices.set(
      invoiceId,
      buildInvoice({
        id: invoiceId,
        subscriptionId,
        organizationId,
        chargeId,
        status: 'open',
        amountPaid: 0,
      })
    );
    await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: 1_800_000_400,
      stripe,
      now: NOW,
    });
    expect((await coverageRows(organizationId))[0]?.status).toBe('revoked');
  });

  test('credit note and refund handlers update the recorded net seat payment', async () => {
    const organizationId = await createTestOrganization('Credit note organization');
    const subscriptionId = 'sub_seat_credit';
    const invoiceId = 'in_seat_credit';
    const chargeId = 'ch_seat_credit';
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId, latestInvoice: invoiceId })
    );
    const invoice = buildInvoice({
      id: invoiceId,
      subscriptionId,
      organizationId,
      chargeId,
    });
    state.invoices.set(invoiceId, invoice);

    await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });

    state.creditNotes.set(invoiceId, [
      buildCreditNote({
        id: 'cn_seat_partial',
        invoiceId,
        amount: 1_000,
        lines: [{ amount: 1_000, discount_amount: 250, invoice_line_item: 'il_seat' }],
      }),
    ]);
    await handlePaidSeatCoverageCreditNoteEvent({
      creditNote: { invoice: invoiceId } as Stripe.CreditNote,
      eventCreated: 1_800_000_200,
      stripe,
    });
    expect((await coverageRows(organizationId))[0]).toMatchObject({
      status: 'active',
      net_paid_amount_cents: 4_150,
    });

    state.refunds.set(chargeId, [buildRefund('re_partial', 900)]);
    await handlePaidSeatCoverageChargeRefundEvent({
      invoice,
      eventCreated: 1_800_000_300,
      stripe,
    });
    expect((await coverageRows(organizationId))[0]).toMatchObject({
      status: 'active',
      net_paid_amount_cents: 3_250,
    });
  });

  test('keeps mixed seat and fee invoice coverage after a verified fee-only refund webhook delivery', async () => {
    const fixture = await setupMixedSeatFeeInvoice({
      refunds: [buildFeeOnlyRefund('re_mixed_fee_only', 500)],
      chargeAmountRefunded: 500,
    });

    await handlePaidSeatCoverageChargeRefundEvent({
      invoice: fixture.invoice,
      eventCreated: STALE_VERSION,
      stripe: fixture.stripe,
    });

    expect(await coverageRows(fixture.organizationId)).toEqual([
      expect.objectContaining({
        invoice_stripe_id: fixture.invoiceId,
        status: 'active',
        paid_seat_quantity: 5,
        net_paid_amount_cents: fixture.seatAmount,
        stripe_event_version: STALE_VERSION,
      }),
    ]);
  });

  test('keeps mixed seat and fee invoice coverage after invoice replay with a verified fee-only refund', async () => {
    const fixture = await setupMixedSeatFeeInvoice({
      refunds: [buildFeeOnlyRefund('re_mixed_fee_only', 500)],
      chargeAmountRefunded: 500,
    });

    await handlePaidSeatCoverageInvoiceEvent({
      invoice: fixture.invoice,
      eventCreated: STALE_VERSION,
      stripe: fixture.stripe,
    });

    expect(await coverageRows(fixture.organizationId)).toEqual([
      expect.objectContaining({
        invoice_stripe_id: fixture.invoiceId,
        status: 'active',
        paid_seat_quantity: 5,
        net_paid_amount_cents: fixture.seatAmount,
        stripe_event_version: STALE_VERSION,
      }),
    ]);
  });

  test('keeps mixed seat and fee invoice coverage after backfill with a verified fee-only refund', async () => {
    const fixture = await setupMixedSeatFeeInvoice({
      refunds: [buildFeeOnlyRefund('re_mixed_fee_only', 500)],
      chargeAmountRefunded: 500,
      insertPurchase: true,
    });

    const summary = await runPaidSeatCoverageBackfill({
      execute: true,
      stripe: fixture.stripe,
      now: NOW,
    });

    expect(summary).toMatchObject({ reconciled: 1, skipped: 0, failed: 0 });
    expect(await coverageRows(fixture.organizationId)).toEqual([
      expect.objectContaining({
        invoice_stripe_id: fixture.invoiceId,
        status: 'active',
        paid_seat_quantity: 5,
        net_paid_amount_cents: fixture.seatAmount,
      }),
    ]);
  });

  test('revokes mixed seat and fee invoice coverage for an unverified refund', async () => {
    const fixture = await setupMixedSeatFeeInvoice({
      refunds: [buildRefund('re_mixed_unverified', 500)],
      chargeAmountRefunded: 500,
    });

    await handlePaidSeatCoverageChargeRefundEvent({
      invoice: fixture.invoice,
      eventCreated: STALE_VERSION,
      stripe: fixture.stripe,
    });

    expect(await coverageRows(fixture.organizationId)).toEqual([
      expect.objectContaining({
        invoice_stripe_id: fixture.invoiceId,
        status: 'revoked',
      }),
    ]);
  });

  test('revokes mixed seat and fee invoice coverage for an over-cap fee refund', async () => {
    const fixture = await setupMixedSeatFeeInvoice({
      refunds: [buildFeeOnlyRefund('re_mixed_over_cap', 600)],
      chargeAmountRefunded: 600,
    });

    await handlePaidSeatCoverageChargeRefundEvent({
      invoice: fixture.invoice,
      eventCreated: STALE_VERSION,
      stripe: fixture.stripe,
    });

    expect(await coverageRows(fixture.organizationId)).toEqual([
      expect.objectContaining({
        invoice_stripe_id: fixture.invoiceId,
        status: 'revoked',
      }),
    ]);
  });

  test('revokes mixed seat and fee invoice coverage when the charge reports unlisted refund principal', async () => {
    const fixture = await setupMixedSeatFeeInvoice({
      refunds: [buildFeeOnlyRefund('re_mixed_fee_only', 500)],
      chargeAmountRefunded: 1_500,
    });

    await handlePaidSeatCoverageChargeRefundEvent({
      invoice: fixture.invoice,
      eventCreated: STALE_VERSION,
      stripe: fixture.stripe,
    });

    expect(await coverageRows(fixture.organizationId)).toEqual([
      expect.objectContaining({
        invoice_stripe_id: fixture.invoiceId,
        status: 'revoked',
      }),
    ]);
  });

  test('carries the pre-payment and post-payment split through the Stripe credit note adapter', async () => {
    const organizationId = await createTestOrganization('Pre-payment credit note organization');
    const subscriptionId = 'sub_seat_pre_payment';
    const invoiceId = 'in_seat_pre_payment';
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId, latestInvoice: invoiceId })
    );
    state.invoices.set(
      invoiceId,
      buildInvoice({
        id: invoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_pre_payment',
        lines: [paidSeatLine({ id: 'il_seat', amount: 10_000, quantity: 5 })],
        amountPaid: 4_000,
      })
    );

    await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });

    state.creditNotes.set(invoiceId, [
      buildCreditNote({
        id: 'cn_pre_payment',
        invoiceId,
        amount: 6_000,
        type: 'pre_payment',
        prePaymentAmount: 6_000,
        postPaymentAmount: 0,
        lines: [{ amount: 6_000, invoice_line_item: 'il_seat' }],
      }),
    ]);
    await handlePaidSeatCoverageCreditNoteEvent({
      creditNote: { invoice: invoiceId } as Stripe.CreditNote,
      eventCreated: NEWER_VERSION,
      stripe,
    });

    expect((await coverageRows(organizationId))[0]).toMatchObject({
      status: 'active',
      net_paid_amount_cents: 4_000,
      paid_seat_quantity: 5,
    });
  });

  test('credit note and dispute events arriving during the first payment write cannot leave stale coverage', async () => {
    const creditOrganizationId = await createTestOrganization('Credit note race organization');
    const creditSubscriptionId = 'sub_credit_race';
    const creditInvoiceId = 'in_credit_race';
    const creditSetup = createFakeStripe();
    creditSetup.state.subscriptions.set(
      creditSubscriptionId,
      buildSubscription({ id: creditSubscriptionId, organizationId: creditOrganizationId })
    );
    creditSetup.state.invoices.set(
      creditInvoiceId,
      buildInvoice({
        id: creditInvoiceId,
        subscriptionId: creditSubscriptionId,
        organizationId: creditOrganizationId,
        chargeId: 'ch_credit_race',
      })
    );
    const creditFetched = deferred();
    const releaseCredit = deferred();
    (
      creditSetup.stripe.creditNotes.list as unknown as {
        mockImplementationOnce(fn: (params: { invoice?: string }) => Promise<unknown>): void;
      }
    ).mockImplementationOnce(async (params: { invoice?: string }) => {
      const snapshot = [...(creditSetup.state.creditNotes.get(params.invoice ?? '') ?? [])];
      creditFetched.resolve();
      await releaseCredit.promise;
      return listResponse(snapshot);
    });

    const paymentWrite = syncPaidSeatCoverageForInvoice({
      invoiceId: creditInvoiceId,
      subscriptionStripeId: creditSubscriptionId,
      eventVersion: STALE_VERSION,
      stripe: creditSetup.stripe,
      now: NOW,
    });
    await creditFetched.promise;
    creditSetup.state.creditNotes.set(creditInvoiceId, [
      buildCreditNote({
        id: 'cn_race',
        invoiceId: creditInvoiceId,
        amount: 4_900,
        lines: [{ amount: 4_900, invoice_line_item: 'il_seat' }],
      }),
    ]);
    const creditEvent = handlePaidSeatCoverageCreditNoteEvent({
      creditNote: { invoice: creditInvoiceId } as Stripe.CreditNote,
      eventCreated: NEWER_VERSION,
      stripe: creditSetup.stripe,
    });
    releaseCredit.resolve();
    await Promise.all([paymentWrite, creditEvent]);
    expect((await coverageRows(creditOrganizationId))[0]).toMatchObject({
      status: 'revoked',
      net_paid_amount_cents: 0,
      stripe_event_version: NEWER_VERSION,
    });

    const disputeOrganizationId = await createTestOrganization('Dispute race organization');
    const disputeSubscriptionId = 'sub_dispute_race';
    const disputeInvoiceId = 'in_dispute_race';
    const disputeChargeId = 'ch_dispute_race';
    const disputeSetup = createFakeStripe();
    const disputeSubscription = buildSubscription({
      id: disputeSubscriptionId,
      organizationId: disputeOrganizationId,
    });
    const disputeInvoice = buildInvoice({
      id: disputeInvoiceId,
      subscriptionId: disputeSubscriptionId,
      organizationId: disputeOrganizationId,
      chargeId: disputeChargeId,
    });
    disputeSetup.state.subscriptions.set(disputeSubscriptionId, disputeSubscription);
    disputeSetup.state.invoices.set(disputeInvoiceId, disputeInvoice);
    disputeSetup.state.invoicePayments = [
      {
        id: 'inpay_dispute_race',
        object: 'invoice_payment',
        status: 'paid',
        invoice: disputeInvoice,
        payment: { type: 'payment_intent', payment_intent: 'pi_dispute_race' },
      } as unknown as Stripe.InvoicePayment,
    ];
    const disputeFetched = deferred();
    const releaseDispute = deferred();
    (
      disputeSetup.stripe.disputes.list as unknown as {
        mockImplementationOnce(fn: (params: { charge?: string }) => Promise<unknown>): void;
      }
    ).mockImplementationOnce(async () => {
      disputeFetched.resolve();
      await releaseDispute.promise;
      return listResponse([]);
    });
    const disputePaymentWrite = syncPaidSeatCoverageForInvoice({
      invoiceId: disputeInvoiceId,
      subscriptionStripeId: disputeSubscriptionId,
      eventVersion: STALE_VERSION,
      stripe: disputeSetup.stripe,
      now: NOW,
    });
    await disputeFetched.promise;
    disputeSetup.state.disputes.set(disputeChargeId, [
      buildDispute('dp_race', 4_900, 'needs_response', disputeChargeId),
    ]);
    const disputeEvent = handlePaidSeatCoverageDisputeEvent({
      charge: {
        id: disputeChargeId,
        customer: 'cus_dispute_race',
        payment_intent: 'pi_dispute_race',
      },
      eventCreated: NEWER_VERSION,
      stripe: disputeSetup.stripe,
    });
    releaseDispute.resolve();
    await Promise.all([disputePaymentWrite, disputeEvent]);
    expect((await coverageRows(disputeOrganizationId))[0]).toMatchObject({
      status: 'revoked',
      net_paid_amount_cents: 0,
      stripe_event_version: NEWER_VERSION,
    });
  });

  test('dispute events resolve the organization invoice and update its coverage', async () => {
    const organizationId = await createTestOrganization('Dispute handler organization');
    const subscriptionId = 'sub_seat_dispute_handler';
    const invoiceId = 'in_seat_dispute_handler';
    const chargeId = 'ch_seat_dispute_handler';
    const subscription = buildSubscription({
      id: subscriptionId,
      organizationId,
      latestInvoice: invoiceId,
    });
    const invoice = buildInvoice({
      id: invoiceId,
      subscriptionId,
      organizationId,
      chargeId,
    });
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(subscriptionId, subscription);
    state.invoices.set(invoiceId, invoice);
    state.charges.set(chargeId, {
      id: chargeId,
      object: 'charge',
      customer: 'cus_seat_dispute_handler',
      payment_intent: 'pi_seat_dispute_handler',
    } as unknown as Stripe.Charge);
    state.invoicePayments = [
      {
        id: 'inpay_dispute_handler',
        object: 'invoice_payment',
        status: 'paid',
        invoice,
        payment: { type: 'payment_intent', payment_intent: 'pi_seat_dispute_handler' },
      } as unknown as Stripe.InvoicePayment,
    ];

    await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });

    state.disputes.set(chargeId, [buildDispute('dp_handler', 4_900, 'needs_response', chargeId)]);
    await handlePaidSeatCoverageDisputeEvent({
      charge: {
        id: chargeId,
        customer: 'cus_seat_dispute_handler',
        payment_intent: 'pi_seat_dispute_handler',
      },
      eventCreated: 1_800_000_200,
      stripe,
    });
    expect((await coverageRows(organizationId))[0]).toMatchObject({ status: 'revoked' });

    state.disputes.set(chargeId, [buildDispute('dp_handler', 4_900, 'won', chargeId)]);
    await handlePaidSeatCoverageDisputeEvent({
      charge: {
        id: chargeId,
        customer: 'cus_seat_dispute_handler',
        payment_intent: 'pi_seat_dispute_handler',
      },
      eventCreated: 1_800_000_300,
      stripe,
    });
    expect((await coverageRows(organizationId))[0]).toMatchObject({
      status: 'active',
      net_paid_amount_cents: 4_900,
    });
  });

  test('dispute handler reuses a pre-resolved invoice without looking it up again', async () => {
    const organizationId = await createTestOrganization(
      'Dispute pre-resolved invoice organization'
    );
    const subscriptionId = 'sub_seat_dispute_pre_resolved';
    const invoiceId = 'in_seat_dispute_pre_resolved';
    const chargeId = 'ch_seat_dispute_pre_resolved';
    const subscription = buildSubscription({
      id: subscriptionId,
      organizationId,
      latestInvoice: invoiceId,
    });
    const invoice = buildInvoice({
      id: invoiceId,
      subscriptionId,
      organizationId,
    });
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(subscriptionId, subscription);
    state.invoices.set(invoiceId, invoice);
    state.charges.set(chargeId, {
      id: chargeId,
      object: 'charge',
      customer: 'cus_seat_dispute_pre_resolved',
      payment_intent: 'pi_seat_dispute_pre_resolved',
    } as unknown as Stripe.Charge);
    state.disputes.set(chargeId, [
      buildDispute('dp_pre_resolved', 4_900, 'needs_response', chargeId),
    ]);

    await handlePaidSeatCoverageDisputeEvent({
      charge: {
        id: chargeId,
        customer: 'cus_seat_dispute_pre_resolved',
        payment_intent: 'pi_seat_dispute_pre_resolved',
      },
      invoice,
      eventCreated: 1_800_000_200,
      stripe,
    });

    expect(stripe.invoicePayments.list).not.toHaveBeenCalled();
    expect(stripe.charges.retrieve).not.toHaveBeenCalled();
    expect((await coverageRows(organizationId))[0]).toMatchObject({ status: 'revoked' });
  });

  test('logs a structured reconciliation failure and rethrows for retry', async () => {
    const { stripe } = createFakeStripe();
    (
      stripe.invoices.retrieve as unknown as { mockRejectedValueOnce(err: unknown): void }
    ).mockRejectedValueOnce(new Error('stripe unavailable'));

    await expect(
      syncPaidSeatCoverageForInvoice({
        invoiceId: 'in_failure_log',
        subscriptionStripeId: 'sub_failure_log',
        eventVersion: STALE_VERSION,
        stripe,
        now: NOW,
      })
    ).rejects.toThrow('stripe unavailable');

    expect(
      logMock().mock.calls.some(call => {
        const details = call[1];
        return (
          typeof details === 'object' &&
          details !== null &&
          (details as Record<string, unknown>).event === PAID_SEAT_COVERAGE_FAILURE_EVENT &&
          (details as Record<string, unknown>).operation === 'invoice'
        );
      })
    ).toBe(true);
  });

  test('concurrent payment, revocation, and backfill writers cannot commit stale state', async () => {
    const organizationId = await createTestOrganization('Concurrent organization');
    const subscriptionId = 'sub_seat_concurrent';
    const invoiceId = 'in_seat_concurrent';
    const chargeId = 'ch_seat_concurrent';
    await insertActivePurchase({ organizationId, subscriptionStripeId: subscriptionId });
    const revokedStripe = createFakeStripe();
    revokedStripe.state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId, latestInvoice: invoiceId })
    );
    revokedStripe.state.invoices.set(
      invoiceId,
      buildInvoice({ id: invoiceId, subscriptionId, organizationId, chargeId })
    );
    revokedStripe.state.refunds.set(chargeId, [buildRefund('re_concurrent', 4_900)]);

    const staleActiveStripe = createFakeStripe();
    staleActiveStripe.state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId, latestInvoice: invoiceId })
    );
    staleActiveStripe.state.invoices.set(
      invoiceId,
      buildInvoice({ id: invoiceId, subscriptionId, organizationId, chargeId })
    );

    await Promise.all([
      syncPaidSeatCoverageForInvoice({
        invoiceId,
        subscriptionStripeId: subscriptionId,
        eventVersion: STALE_VERSION,
        stripe: staleActiveStripe.stripe,
        now: NOW,
      }),
      syncPaidSeatCoverageForInvoice({
        invoiceId,
        subscriptionStripeId: subscriptionId,
        eventVersion: NEWER_VERSION,
        stripe: revokedStripe.stripe,
        now: NOW,
      }),
      reconcilePaidSeatCoverageForBackfill({
        organizationId,
        stripe: revokedStripe.stripe,
        now: NOW,
      }),
    ]);

    const rows = await coverageRows(organizationId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'revoked',
      net_paid_amount_cents: 0,
    });
  });

  test('backfill reconciles active paid subscriptions and removes stale coverage', async () => {
    const activeOrganizationId = await createTestOrganization('Backfill active organization');
    const staleOrganizationId = await createTestOrganization('Backfill stale organization');
    const subscriptionId = 'sub_backfill_active';
    const invoiceId = 'in_backfill_active';
    await insertActivePurchase({
      organizationId: activeOrganizationId,
      subscriptionStripeId: subscriptionId,
    });
    await insertActivePurchase({
      organizationId: staleOrganizationId,
      subscriptionStripeId: 'sub_backfill_ended',
      status: 'ended',
    });

    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({
        id: subscriptionId,
        organizationId: activeOrganizationId,
        latestInvoice: invoiceId,
      })
    );
    state.invoices.set(
      invoiceId,
      buildInvoice({
        id: invoiceId,
        subscriptionId,
        organizationId: activeOrganizationId,
        chargeId: 'ch_backfill_active',
      })
    );

    await db.insert(organization_paid_seat_coverage).values([
      {
        organization_id: activeOrganizationId,
        subscription_stripe_id: 'sub_backfill_old',
        invoice_stripe_id: 'in_backfill_old',
        period_start: new Date((PERIOD_START - 60 * 24 * 3600) * 1000).toISOString(),
        period_end: new Date((PERIOD_START - 30 * 24 * 3600) * 1000).toISOString(),
        paid_seat_quantity: 3,
        net_paid_amount_cents: 2_900,
        subscription_status: 'active',
        status: 'active',
        stripe_event_version: 1,
      },
      {
        organization_id: staleOrganizationId,
        subscription_stripe_id: 'sub_backfill_ended',
        invoice_stripe_id: 'in_backfill_stale',
        period_start: new Date(PERIOD_START * 1000).toISOString(),
        period_end: new Date(PERIOD_END * 1000).toISOString(),
        paid_seat_quantity: 2,
        net_paid_amount_cents: 1_900,
        subscription_status: 'active',
        status: 'active',
        stripe_event_version: 1,
      },
    ]);

    const dryRun = await runPaidSeatCoverageBackfill({
      execute: false,
      stripe,
      now: NOW,
    });
    expect(dryRun.organizations).toBe(2);
    expect(await coverageRows(activeOrganizationId)).toHaveLength(1);

    const summary = await runPaidSeatCoverageBackfill({
      execute: true,
      stripe,
      now: NOW,
    });
    expect(summary).toMatchObject({
      organizations: 2,
      reconciled: 1,
      skipped: 1,
    });

    const activeRows = await coverageRows(activeOrganizationId);
    expect(activeRows).toHaveLength(1);
    expect(activeRows[0]).toMatchObject({
      invoice_stripe_id: invoiceId,
      subscription_stripe_id: subscriptionId,
      status: 'active',
      net_paid_amount_cents: 4_900,
      paid_seat_quantity: 5,
    });
    expect(await coverageRows(staleOrganizationId)).toHaveLength(0);
  });

  test('backfill evaluates overlapping candidates and picks a qualifying renewal over a refunded proration', async () => {
    const organizationId = await createTestOrganization(
      'Backfill overlapping candidates organization'
    );
    const subscriptionId = 'sub_backfill_overlap';
    const prorationInvoiceId = 'in_backfill_refunded_proration';
    const renewalInvoiceId = 'in_backfill_qualifying_renewal';
    await insertActivePurchase({ organizationId, subscriptionStripeId: subscriptionId });
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({
        id: subscriptionId,
        organizationId,
        latestInvoice: renewalInvoiceId,
      })
    );
    state.invoices.set(
      prorationInvoiceId,
      buildInvoice({
        id: prorationInvoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_backfill_proration',
        lines: [paidSeatLine({ id: 'il_proration_seat', amount: 1_000, quantity: 1 })],
        amountPaid: 1_000,
      })
    );
    state.invoices.set(
      renewalInvoiceId,
      buildInvoice({
        id: renewalInvoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_backfill_renewal',
        lines: [paidSeatLine({ id: 'il_renewal_seat', amount: 4_900, quantity: 5 })],
        amountPaid: 4_900,
      })
    );
    state.refunds.set('ch_backfill_proration', [buildRefund('re_backfill_proration', 1_000)]);

    const summary = await runPaidSeatCoverageBackfill({
      execute: true,
      stripe,
      now: NOW,
    });

    expect(summary).toMatchObject({ reconciled: 1, skipped: 0 });
    const rows = await coverageRows(organizationId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      invoice_stripe_id: renewalInvoiceId,
      status: 'active',
      net_paid_amount_cents: 4_900,
      paid_seat_quantity: 5,
    });
  });

  test('backfill uses the seat service period and serializes cleanup against renewal writes', async () => {
    const serviceOrganizationId = await createTestOrganization(
      'Backfill service period organization'
    );
    const serviceSubscriptionId = 'sub_backfill_service_period';
    const serviceInvoiceId = 'in_backfill_service_period';
    await insertActivePurchase({
      organizationId: serviceOrganizationId,
      subscriptionStripeId: serviceSubscriptionId,
    });
    const serviceStart = Math.floor(NOW.getTime() / 1000) - 3600;
    const serviceEnd = serviceStart + 30 * 24 * 3600;
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      serviceSubscriptionId,
      buildSubscription({ id: serviceSubscriptionId, organizationId: serviceOrganizationId })
    );
    state.invoices.set(
      serviceInvoiceId,
      buildInvoice({
        id: serviceInvoiceId,
        subscriptionId: serviceSubscriptionId,
        organizationId: serviceOrganizationId,
        chargeId: 'ch_backfill_service_period',
        periodStart: serviceStart,
        periodEnd: serviceStart,
        lines: [
          paidSeatLine({
            id: 'il_service_seat',
            period: { start: serviceStart, end: serviceEnd },
          }),
        ],
      })
    );

    const summary = await runPaidSeatCoverageBackfill({
      execute: true,
      stripe,
      now: NOW,
    });
    expect(summary.reconciled).toBe(1);
    const rows = await coverageRows(serviceOrganizationId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ invoice_stripe_id: serviceInvoiceId, status: 'active' });
    expect(new Date(rows[0]!.period_end).getTime()).toBe(serviceEnd * 1000);

    await cleanupDbForTest();
    const renewalOrganizationId = await createTestOrganization(
      'Backfill renewal race organization'
    );
    const renewalSubscriptionId = 'sub_backfill_renewal_race';
    const renewalInvoiceId = 'in_backfill_renewal_race';
    await insertActivePurchase({
      organizationId: renewalOrganizationId,
      subscriptionStripeId: renewalSubscriptionId,
    });
    await db.insert(organization_paid_seat_coverage).values({
      organization_id: renewalOrganizationId,
      subscription_stripe_id: renewalSubscriptionId,
      invoice_stripe_id: 'in_backfill_stale_race',
      period_start: new Date((PERIOD_START - 60 * 24 * 3600) * 1000).toISOString(),
      period_end: new Date((PERIOD_START - 30 * 24 * 3600) * 1000).toISOString(),
      paid_seat_quantity: 5,
      net_paid_amount_cents: 4_900,
      subscription_status: 'active',
      status: 'active',
      stripe_event_version: 1,
    });
    const raceStripe = createFakeStripe();
    const renewalSubscription = buildSubscription({
      id: renewalSubscriptionId,
      organizationId: renewalOrganizationId,
      latestInvoice: renewalInvoiceId,
    });
    raceStripe.state.subscriptions.set(renewalSubscriptionId, renewalSubscription);
    const renewalInvoice = buildInvoice({
      id: renewalInvoiceId,
      subscriptionId: renewalSubscriptionId,
      organizationId: renewalOrganizationId,
      chargeId: 'ch_backfill_renewal_race',
    });
    const backfillFetched = deferred();
    const releaseBackfill = deferred();
    (
      raceStripe.stripe.invoices.list as unknown as {
        mockImplementationOnce(
          fn: (params: { subscription?: string; status?: string }) => Promise<unknown>
        ): void;
      }
    ).mockImplementationOnce(async () => {
      backfillFetched.resolve();
      await releaseBackfill.promise;
      return listResponse([]);
    });
    const backfillPromise = runPaidSeatCoverageBackfill({
      execute: true,
      stripe: raceStripe.stripe,
      now: NOW,
    });
    await backfillFetched.promise;
    raceStripe.state.invoices.set(renewalInvoiceId, renewalInvoice);
    const renewalWrite = syncPaidSeatCoverageForInvoice({
      invoiceId: renewalInvoiceId,
      subscriptionStripeId: renewalSubscriptionId,
      eventVersion: NEWER_VERSION,
      stripe: raceStripe.stripe,
      now: NOW,
    });
    releaseBackfill.resolve();
    await Promise.all([backfillPromise, renewalWrite]);
    const renewalRows = await coverageRows(renewalOrganizationId);
    expect(renewalRows).toHaveLength(1);
    expect(renewalRows[0]).toMatchObject({
      invoice_stripe_id: renewalInvoiceId,
      status: 'active',
    });
  });

  test('backfill rechecks stale purchase snapshots before deleting coverage rows', async () => {
    const pauseOrganizationId = '00000000-0000-4000-8000-000000000001';
    const newActiveOrganizationId = '00000000-0000-4000-8000-000000000002';
    await db.insert(organizations).values([
      { id: pauseOrganizationId, name: 'Backfill pause organization' },
      { id: newActiveOrganizationId, name: 'Backfill snapshot race organization' },
    ]);
    const pauseSubscriptionId = 'sub_backfill_pause';
    const newSubscriptionId = 'sub_backfill_new_active';
    const newInvoiceId = 'in_backfill_new_active';
    await insertActivePurchase({
      organizationId: pauseOrganizationId,
      subscriptionStripeId: pauseSubscriptionId,
    });
    await insertActivePurchase({
      organizationId: newActiveOrganizationId,
      subscriptionStripeId: 'sub_backfill_old_ended',
      status: 'ended',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    await db.insert(organization_paid_seat_coverage).values({
      organization_id: newActiveOrganizationId,
      subscription_stripe_id: 'sub_backfill_old_ended',
      invoice_stripe_id: 'in_backfill_old_ended',
      period_start: new Date(PERIOD_START * 1000).toISOString(),
      period_end: new Date(PERIOD_END * 1000).toISOString(),
      paid_seat_quantity: 5,
      net_paid_amount_cents: 4_900,
      subscription_status: 'active',
      status: 'active',
      stripe_event_version: 1,
    });

    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      pauseSubscriptionId,
      buildSubscription({ id: pauseSubscriptionId, organizationId: pauseOrganizationId })
    );
    const pauseFetched = deferred();
    const releasePause = deferred();
    (
      stripe.invoices.list as unknown as {
        mockImplementationOnce(
          fn: (params: { subscription?: string; status?: string }) => Promise<unknown>
        ): void;
      }
    ).mockImplementationOnce(async () => {
      pauseFetched.resolve();
      await releasePause.promise;
      return listResponse([]);
    });

    const backfillPromise = runPaidSeatCoverageBackfill({
      execute: true,
      stripe,
      now: NOW,
    });
    await pauseFetched.promise;
    await insertActivePurchase({
      organizationId: newActiveOrganizationId,
      subscriptionStripeId: newSubscriptionId,
      createdAt: new Date().toISOString(),
    });
    state.subscriptions.set(
      newSubscriptionId,
      buildSubscription({ id: newSubscriptionId, organizationId: newActiveOrganizationId })
    );
    const newInvoice = buildInvoice({
      id: newInvoiceId,
      subscriptionId: newSubscriptionId,
      organizationId: newActiveOrganizationId,
      chargeId: 'ch_backfill_new_active',
    });
    state.invoices.set(newInvoiceId, newInvoice);
    const newCoverage = await syncPaidSeatCoverageForInvoice({
      invoiceId: newInvoiceId,
      subscriptionStripeId: newSubscriptionId,
      eventVersion: NEWER_VERSION,
      stripe,
      now: NOW,
    });
    expect(newCoverage).toMatchObject({ status: 'active' });
    releasePause.resolve();
    await backfillPromise;

    const rows = await coverageRows(newActiveOrganizationId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      invoice_stripe_id: newInvoiceId,
      subscription_stripe_id: newSubscriptionId,
      status: 'active',
    });
  });

  test('backfill removes coverage when the active subscription has no paid invoice covering now', async () => {
    const organizationId = await createTestOrganization('Backfill missing invoice organization');
    const subscriptionId = 'sub_backfill_no_invoice';
    await insertActivePurchase({ organizationId, subscriptionStripeId: subscriptionId });
    await db.insert(organization_paid_seat_coverage).values({
      organization_id: organizationId,
      subscription_stripe_id: subscriptionId,
      invoice_stripe_id: 'in_backfill_expired',
      period_start: new Date((PERIOD_START - 60 * 24 * 3600) * 1000).toISOString(),
      period_end: new Date((PERIOD_START - 30 * 24 * 3600) * 1000).toISOString(),
      paid_seat_quantity: 5,
      net_paid_amount_cents: 4_900,
      subscription_status: 'active',
      status: 'active',
      stripe_event_version: 1,
    });
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId })
    );

    const summary = await runPaidSeatCoverageBackfill({
      execute: true,
      stripe,
      now: NOW,
    });
    expect(summary.skipped).toBe(1);
    expect(await coverageRows(organizationId)).toHaveLength(0);
  });

  test('backfill counts a failed organization and continues with the rest', async () => {
    const failingOrganizationId = await createTestOrganization('Backfill failing organization');
    const healthyOrganizationId = await createTestOrganization('Backfill healthy organization');
    const healthySubscriptionId = 'sub_backfill_healthy';
    const healthyInvoiceId = 'in_backfill_healthy';
    await insertActivePurchase({
      organizationId: failingOrganizationId,
      subscriptionStripeId: 'sub_backfill_missing',
    });
    await insertActivePurchase({
      organizationId: healthyOrganizationId,
      subscriptionStripeId: healthySubscriptionId,
    });
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      healthySubscriptionId,
      buildSubscription({
        id: healthySubscriptionId,
        organizationId: healthyOrganizationId,
        latestInvoice: healthyInvoiceId,
      })
    );
    state.invoices.set(
      healthyInvoiceId,
      buildInvoice({
        id: healthyInvoiceId,
        subscriptionId: healthySubscriptionId,
        organizationId: healthyOrganizationId,
        chargeId: 'ch_backfill_healthy',
      })
    );
    const lines: string[] = [];

    const summary = await runPaidSeatCoverageBackfill({
      execute: true,
      stripe,
      now: NOW,
      log: line => lines.push(line),
    });

    expect(summary).toMatchObject({
      organizations: 2,
      reconciled: 1,
      skipped: 0,
      failed: 1,
    });
    expect(
      lines.some(line => line.startsWith(`failed organization ${failingOrganizationId}`))
    ).toBe(true);
    expect(await coverageRows(healthyOrganizationId)).toHaveLength(1);
    expect(await coverageRows(failingOrganizationId)).toHaveLength(0);
  });

  test('subscription sync reuses the locked subscription without a duplicate retrieve', async () => {
    const organizationId = await createTestOrganization('Subscription reuse organization');
    const subscriptionId = 'sub_reuse_subscription';
    const invoiceId = 'in_reuse_subscription';
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({
        id: subscriptionId,
        organizationId,
        latestInvoice: invoiceId,
      })
    );
    state.invoices.set(
      invoiceId,
      buildInvoice({
        id: invoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_reuse_subscription',
      })
    );

    const row = await syncPaidSeatCoverageForSubscription({
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });

    expect(row).toMatchObject({ invoice_stripe_id: invoiceId, status: 'active' });
    expect(stripe.subscriptions.retrieve).toHaveBeenCalledTimes(1);
    expect(stripe.invoices.retrieve).toHaveBeenCalledTimes(1);
  });

  test('backfill reuses locked subscription, invoice, and paginated invoice lines', async () => {
    const organizationId = await createTestOrganization('Backfill reuse organization');
    const subscriptionId = 'sub_backfill_reuse';
    const invoiceId = 'in_backfill_reuse';
    await insertActivePurchase({ organizationId, subscriptionStripeId: subscriptionId });
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId, latestInvoice: invoiceId })
    );
    const invoice = buildInvoice({
      id: invoiceId,
      subscriptionId,
      organizationId,
      chargeId: 'ch_backfill_reuse',
    });
    invoice.lines = {
      object: 'list',
      data: [paidSeatLine({ id: 'il_backfill_seat' })],
      has_more: true,
      url: '/v1/test',
    } as unknown as Stripe.ApiList<Stripe.InvoiceLineItem>;
    state.invoices.set(invoiceId, invoice);
    (
      stripe.invoices.listLineItems as unknown as {
        mockImplementation(fn: () => Promise<unknown>): void;
      }
    ).mockImplementation(async () =>
      listResponse([
        invoiceLine({
          id: 'il_backfill_noop',
          amount: 0,
          priceId: 'price_backfill_noop',
          productId: 'prod_backfill_noop',
        }),
      ])
    );

    const result = await reconcilePaidSeatCoverageForBackfill({
      organizationId,
      stripe,
      now: NOW,
    });

    expect(result.row).toMatchObject({
      invoice_stripe_id: invoiceId,
      subscription_stripe_id: subscriptionId,
      status: 'active',
      paid_seat_quantity: 5,
      net_paid_amount_cents: 4_900,
    });
    expect(stripe.subscriptions.retrieve).toHaveBeenCalledTimes(1);
    expect(stripe.invoices.retrieve).not.toHaveBeenCalled();
    expect(stripe.invoices.listLineItems).toHaveBeenCalledTimes(1);
  });

  test('retains embedded credit note lines before paging', async () => {
    const organizationId = await createTestOrganization('Embedded credit note lines organization');
    const subscriptionId = 'sub_embedded_credit_note_lines';
    const invoiceId = 'in_embedded_credit_note_lines';
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId, latestInvoice: invoiceId })
    );
    state.invoices.set(
      invoiceId,
      buildInvoice({
        id: invoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_embedded_credit_note_lines',
      })
    );
    state.creditNotes.set(invoiceId, [
      {
        ...buildCreditNote({
          id: 'cn_embedded_lines',
          invoiceId,
          amount: 1_000,
          lines: [{ amount: 1_000, invoice_line_item: 'il_seat' }],
        }),
        lines: {
          object: 'list',
          data: [
            {
              id: 'cnl_embedded_seat',
              object: 'credit_note_line_item',
              amount: 1_000,
              discount_amount: 0,
              invoice_line_item: 'il_seat',
            },
          ],
          has_more: true,
          url: '/v1/test',
        },
      } as unknown as Stripe.CreditNote,
    ]);
    (
      stripe.creditNotes.listLineItems as unknown as {
        mockImplementation(fn: (id: string) => Promise<unknown>): void;
      }
    ).mockImplementation(async () =>
      listResponse([
        {
          id: 'cnl_next_noop',
          object: 'credit_note_line_item',
          amount: 0,
          discount_amount: 0,
          invoice_line_item: 'il_other',
        },
      ])
    );

    const row = await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });

    expect(row).toMatchObject({ status: 'active', net_paid_amount_cents: 3_900 });
    expect(stripe.creditNotes.listLineItems).toHaveBeenCalledTimes(1);
    expect(stripe.creditNotes.listLineItems).toHaveBeenCalledWith('cn_embedded_lines', {
      limit: 100,
      starting_after: 'cnl_embedded_seat',
    });
  });

  test('fetches invoice and subscription concurrently under the locks', async () => {
    const organizationId = await createTestOrganization('Concurrent retrieve organization');
    const subscriptionId = 'sub_concurrent_retrieve';
    const invoiceId = 'in_concurrent_retrieve';
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId })
    );
    state.invoices.set(
      invoiceId,
      buildInvoice({
        id: invoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_concurrent_retrieve',
      })
    );
    const tracker = createConcurrencyTracker();
    (
      stripe.invoices.retrieve as unknown as {
        mockImplementation(fn: (id: string) => Promise<unknown>): void;
      }
    ).mockImplementation((id: string) =>
      tracker.track(async () => {
        const invoice = state.invoices.get(id);
        if (!invoice) throw new Error(`Invoice not found: ${id}`);
        return invoice;
      })
    );
    (
      stripe.subscriptions.retrieve as unknown as {
        mockImplementation(fn: (id: string) => Promise<unknown>): void;
      }
    ).mockImplementation((id: string) =>
      tracker.track(async () => {
        const subscription = state.subscriptions.get(id);
        if (!subscription) throw new Error(`Subscription not found: ${id}`);
        return subscription;
      })
    );

    const row = await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });

    expect(row).toMatchObject({ status: 'active' });
    expect(tracker.state.max).toBe(2);
  });

  test('resolves paginated lines, payments, and credit notes concurrently', async () => {
    const organizationId = await createTestOrganization('Concurrent evidence organization');
    const subscriptionId = 'sub_concurrent_evidence';
    const invoiceId = 'in_concurrent_evidence';
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId })
    );
    const invoice = buildInvoice({
      id: invoiceId,
      subscriptionId,
      organizationId,
      paymentList: [
        {
          id: 'inpay_concurrent_evidence',
          object: 'invoice_payment',
          status: 'paid',
          invoice: invoiceId,
          payment: { type: 'payment_intent', payment_intent: 'pi_concurrent_evidence' },
        } as unknown as Stripe.InvoicePayment,
      ],
      amountPaid: 4_900,
    });
    invoice.lines = {
      object: 'list',
      data: [paidSeatLine({ id: 'il_concurrent_evidence_seat' })],
      has_more: true,
      url: '/v1/test',
    } as unknown as Stripe.ApiList<Stripe.InvoiceLineItem>;
    state.invoices.set(invoiceId, invoice);
    state.paymentIntents.set('pi_concurrent_evidence', {
      id: 'pi_concurrent_evidence',
      object: 'payment_intent',
      latest_charge: 'ch_concurrent_evidence',
    } as unknown as Stripe.PaymentIntent);
    const tracker = createConcurrencyTracker();
    (
      stripe.invoices.listLineItems as unknown as {
        mockImplementation(fn: (id: string) => Promise<unknown>): void;
      }
    ).mockImplementation((id: string) =>
      tracker.track(async () =>
        listResponse([
          invoiceLine({
            id: `il_${id}_noop`,
            amount: 0,
            priceId: 'price_concurrent_noop',
            productId: 'prod_concurrent_noop',
          }),
        ])
      )
    );
    (
      stripe.paymentIntents.retrieve as unknown as {
        mockImplementation(fn: (id: string) => Promise<unknown>): void;
      }
    ).mockImplementation((id: string) => tracker.track(async () => state.paymentIntents.get(id)));
    (
      stripe.creditNotes.list as unknown as {
        mockImplementation(fn: (params: { invoice?: string }) => Promise<unknown>): void;
      }
    ).mockImplementation((params: { invoice?: string }) =>
      tracker.track(async () => listResponse(state.creditNotes.get(params.invoice ?? '') ?? []))
    );

    const row = await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });

    expect(row).toMatchObject({ status: 'active', net_paid_amount_cents: 4_900 });
    expect(tracker.state.max).toBeGreaterThanOrEqual(2);
    expect(tracker.state.max).toBeLessThanOrEqual(5);
  });

  test('reconciles many charges with bounded concurrent refund and dispute reads', async () => {
    const organizationId = await createTestOrganization('Bounded charge reads organization');
    const subscriptionId = 'sub_bounded_charge_reads';
    const invoiceId = 'in_bounded_charge_reads';
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId })
    );
    const chargeCount = 12;
    const chargeIds = Array.from({ length: chargeCount }, (_, index) => `ch_bounded_${index}`);
    state.invoices.set(
      invoiceId,
      buildInvoice({
        id: invoiceId,
        subscriptionId,
        organizationId,
        paymentList: chargeIds.map(chargeId => invoicePayment(invoiceId, chargeId)),
      })
    );
    for (const chargeId of chargeIds) {
      state.refunds.set(chargeId, []);
      state.disputes.set(chargeId, []);
    }
    const tracker = createConcurrencyTracker();
    (
      stripe.refunds.list as unknown as {
        mockImplementation(fn: (params: { charge?: string }) => Promise<unknown>): void;
      }
    ).mockImplementation((params: { charge?: string }) =>
      tracker.track(async () => listResponse(state.refunds.get(params.charge ?? '') ?? []))
    );
    (
      stripe.disputes.list as unknown as {
        mockImplementation(fn: (params: { charge?: string }) => Promise<unknown>): void;
      }
    ).mockImplementation((params: { charge?: string }) =>
      tracker.track(async () => listResponse(state.disputes.get(params.charge ?? '') ?? []))
    );

    const row = await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });

    expect(row).toMatchObject({ status: 'active', net_paid_amount_cents: 4_900 });
    expect(tracker.state.max).toBeGreaterThanOrEqual(2);
    expect(tracker.state.max).toBeLessThanOrEqual(5);
    expect(stripe.refunds.list).toHaveBeenCalledTimes(chargeCount);
    expect(stripe.disputes.list).toHaveBeenCalledTimes(chargeCount);
  });

  test('deduplicates and concurrently resolves payment intents for invoice payments', async () => {
    const organizationId = await createTestOrganization('Concurrent payment intent organization');
    const subscriptionId = 'sub_concurrent_payment_intents';
    const invoiceId = 'in_concurrent_payment_intents';
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId })
    );
    const uniquePaymentIntents = Array.from({ length: 8 }, (_, index) => `pi_bounded_${index}`);
    const paymentIntents = [...uniquePaymentIntents, uniquePaymentIntents[0]!];
    state.invoices.set(
      invoiceId,
      buildInvoice({
        id: invoiceId,
        subscriptionId,
        organizationId,
        paymentList: paymentIntents.map((paymentIntentId, index) => ({
          id: `inpay_bounded_${index}`,
          object: 'invoice_payment',
          status: 'paid',
          invoice: invoiceId,
          payment: { type: 'payment_intent', payment_intent: paymentIntentId },
        })) as unknown as Stripe.InvoicePayment[],
      })
    );
    for (const [index, paymentIntentId] of uniquePaymentIntents.entries()) {
      state.paymentIntents.set(paymentIntentId, {
        id: paymentIntentId,
        object: 'payment_intent',
        latest_charge: `ch_payment_intent_${index}`,
      } as unknown as Stripe.PaymentIntent);
    }
    const tracker = createConcurrencyTracker();
    (
      stripe.paymentIntents.retrieve as unknown as {
        mockImplementation(fn: (id: string) => Promise<unknown>): void;
      }
    ).mockImplementation((id: string) =>
      tracker.track(async () => {
        const intent = state.paymentIntents.get(id);
        if (!intent) throw new Error(`PaymentIntent not found: ${id}`);
        return intent;
      })
    );

    const row = await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });

    expect(row).toMatchObject({ status: 'active', net_paid_amount_cents: 4_900 });
    expect(stripe.paymentIntents.retrieve).toHaveBeenCalledTimes(uniquePaymentIntents.length);
    expect(tracker.state.max).toBeGreaterThanOrEqual(2);
    expect(tracker.state.max).toBeLessThanOrEqual(5);
  });

  test('paginates credit note lines with bounded concurrency', async () => {
    const organizationId = await createTestOrganization(
      'Concurrent credit note lines organization'
    );
    const subscriptionId = 'sub_paged_credit_notes';
    const invoiceId = 'in_paged_credit_notes';
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId })
    );
    state.invoices.set(
      invoiceId,
      buildInvoice({
        id: invoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_paged_credit_notes',
      })
    );
    const creditNoteCount = 6;
    state.creditNotes.set(
      invoiceId,
      Array.from({ length: creditNoteCount }, (_, index) => ({
        ...buildCreditNote({
          id: `cn_paged_${index}`,
          invoiceId,
          amount: 0,
          lines: [],
          status: 'void',
        }),
        lines: {
          object: 'list',
          data: [],
          has_more: true,
          url: '/v1/test',
        },
      })) as unknown as Stripe.CreditNote[]
    );
    const tracker = createConcurrencyTracker();
    (
      stripe.creditNotes.listLineItems as unknown as {
        mockImplementation(fn: (id: string) => Promise<unknown>): void;
      }
    ).mockImplementation(() => tracker.track(async () => listResponse([])));

    const row = await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });

    expect(row).toMatchObject({ status: 'active' });
    expect(stripe.creditNotes.listLineItems).toHaveBeenCalledTimes(creditNoteCount);
    expect(tracker.state.max).toBeGreaterThanOrEqual(2);
    expect(tracker.state.max).toBeLessThanOrEqual(5);
  });

  test('invoice sync reuses the fetched invoice when the subscription id is omitted', async () => {
    const organizationId = await createTestOrganization('Prefetched invoice organization');
    const subscriptionId = 'sub_prefetched_invoice';
    const invoiceId = 'in_prefetched_invoice';
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId })
    );
    state.invoices.set(
      invoiceId,
      buildInvoice({
        id: invoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_prefetched_invoice',
      })
    );

    const row = await syncPaidSeatCoverageForInvoice({
      invoiceId,
      eventVersion: STALE_VERSION,
      stripe,
      now: NOW,
    });

    expect(row).toMatchObject({ invoice_stripe_id: invoiceId, status: 'active' });
    expect(stripe.invoices.retrieve).toHaveBeenCalledTimes(1);
  });

  test('Stripe reads run outside the database transaction without blocking concurrent writers', async () => {
    const organizationId = await createTestOrganization('Outside transaction organization');
    const subscriptionId = 'sub_outside_transaction';
    const invoiceId = 'in_outside_transaction';
    const { stripe, state } = createFakeStripe();
    state.subscriptions.set(
      subscriptionId,
      buildSubscription({ id: subscriptionId, organizationId, latestInvoice: invoiceId })
    );
    state.invoices.set(
      invoiceId,
      buildInvoice({
        id: invoiceId,
        subscriptionId,
        organizationId,
        chargeId: 'ch_outside_transaction',
      })
    );

    const transactionTracker = trackActiveTransactions();
    const observedDepths: number[] = [];
    const invoiceFetched = deferred();
    const releaseInvoice = deferred();
    let pauseFirstInvoice = true;
    (
      stripe.invoices.retrieve as unknown as {
        mockImplementation(fn: (id: string) => Promise<unknown>): void;
      }
    ).mockImplementation(async (id: string) => {
      observedDepths.push(transactionTracker.active());
      const invoice = state.invoices.get(id);
      if (!invoice) throw new Error(`Invoice not found: ${id}`);
      if (pauseFirstInvoice) {
        pauseFirstInvoice = false;
        invoiceFetched.resolve();
        await releaseInvoice.promise;
      }
      return invoice;
    });
    (
      stripe.subscriptions.retrieve as unknown as {
        mockImplementation(fn: (id: string) => Promise<unknown>): void;
      }
    ).mockImplementation(async (id: string) => {
      observedDepths.push(transactionTracker.active());
      const subscription = state.subscriptions.get(id);
      if (!subscription) throw new Error(`Subscription not found: ${id}`);
      return subscription;
    });

    let firstWrite: Promise<unknown> | undefined;
    let newerWrite: Promise<unknown> | undefined;
    try {
      firstWrite = syncPaidSeatCoverageForInvoice({
        invoiceId,
        subscriptionStripeId: subscriptionId,
        eventVersion: STALE_VERSION,
        stripe,
        now: NOW,
      });
      await invoiceFetched.promise;

      newerWrite = syncPaidSeatCoverageForInvoice({
        invoiceId,
        subscriptionStripeId: subscriptionId,
        eventVersion: NEWER_VERSION,
        stripe,
        now: NOW,
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          newerWrite,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('Stripe read blocked a concurrent paid-seat writer')),
              2_000
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }

      expect(observedDepths.length).toBeGreaterThanOrEqual(2);
      expect(observedDepths.every(depth => depth === 0)).toBe(true);
      expect(await coverageRows(organizationId)).toEqual([
        expect.objectContaining({
          invoice_stripe_id: invoiceId,
          status: 'active',
          stripe_event_version: NEWER_VERSION,
        }),
      ]);
    } finally {
      releaseInvoice.resolve();
      await Promise.allSettled([firstWrite, newerWrite]);
      transactionTracker.restore();
    }
  });
});
