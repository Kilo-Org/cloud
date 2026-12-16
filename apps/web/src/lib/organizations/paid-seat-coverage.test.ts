import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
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
  handlePaidSeatCoverageChargeRefundEvent,
  handlePaidSeatCoverageCreditNoteEvent,
  handlePaidSeatCoverageDisputeEvent,
  reconcilePaidSeatCoverageForBackfill,
  syncPaidSeatCoverageForInvoice,
  syncPaidSeatCoverageForSubscription,
} from '@/lib/organizations/paid-seat-coverage';
import { runPaidSeatCoverageBackfill } from '@/lib/organizations/paid-seat-coverage-backfill';

const seatProductId = [...SEAT_PRODUCT_IDS][0]!;
const seatPriceId = [...SEAT_PRICE_IDS][0]!;
const NOW = new Date('2026-06-15T12:00:00.000Z');
const PERIOD_START = Math.floor(NOW.getTime() / 1000) - 10 * 24 * 3600;
const PERIOD_END = Math.floor(NOW.getTime() / 1000) + 20 * 24 * 3600;
const STALE_VERSION = 1_800_000_000;
const NEWER_VERSION = 1_800_000_100;

type FakeStripeState = {
  invoices: Map<string, Stripe.Invoice>;
  subscriptions: Map<string, Stripe.Subscription>;
  refunds: Map<string, Stripe.Refund[]>;
  disputes: Map<string, Stripe.Dispute[]>;
  creditNotes: Map<string, Stripe.CreditNote[]>;
  charges: Map<string, Stripe.Charge>;
  invoicePayments: Stripe.InvoicePayment[];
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
      list: jest.fn(async () => listResponse(state.invoicePayments)),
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
    metadata: {},
    parent: null,
    period: { start: PERIOD_START, end: PERIOD_END },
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
  overrides: { id?: string; amount?: number; quantity?: number; discountAmount?: number } = {}
) {
  return invoiceLine({
    id: overrides.id ?? 'il_seat',
    amount: overrides.amount ?? 4_900,
    quantity: overrides.quantity ?? 5,
    priceId: seatPriceId,
    productId: seatProductId,
    discountAmount: overrides.discountAmount,
  });
}

function buildInvoice(params: {
  id: string;
  subscriptionId: string;
  organizationId?: string;
  chargeId?: string;
  lines?: Stripe.InvoiceLineItem[];
  amountPaid?: number;
  status?: Stripe.Invoice['status'];
  periodStart?: number;
  periodEnd?: number;
}): Stripe.Invoice {
  const payments = params.chargeId
    ? {
        object: 'list',
        has_more: false,
        url: '/v1/invoice_payments',
        data: [
          {
            id: `inpay_${params.id}`,
            object: 'invoice_payment',
            status: 'paid',
            invoice: params.id,
            payment: { type: 'charge', charge: params.chargeId },
          },
        ],
      }
    : { object: 'list', has_more: false, url: '/v1/invoice_payments', data: [] };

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
    payments,
    parent: {
      type: 'subscription_details',
      quote_details: null,
      subscription_details: {
        subscription: params.subscriptionId,
        metadata: {
          type: 'seats',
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

function buildRefund(id: string, amount: number, status = 'succeeded'): Stripe.Refund {
  return { id, object: 'refund', amount, status } as unknown as Stripe.Refund;
}

function buildDispute(
  id: string,
  amount: number,
  status: Stripe.Dispute['status'],
  chargeId = 'ch_seat'
): Stripe.Dispute {
  return { id, object: 'dispute', amount, status, charge: chargeId } as unknown as Stripe.Dispute;
}

function buildCreditNote(params: {
  id: string;
  invoiceId: string;
  amount: number;
  lines: Array<{ amount: number; invoice_line_item?: string }>;
  status?: string;
}): Stripe.CreditNote {
  return {
    id: params.id,
    object: 'credit_note',
    status: params.status ?? 'issued',
    amount: params.amount,
    invoice: params.invoiceId,
    refunds: [],
    lines: listResponse(params.lines),
  } as unknown as Stripe.CreditNote;
}

async function createTestOrganization(name: string): Promise<string> {
  const organization = await createOrganization(name);
  return organization.id;
}

function coverageRows(organizationId: string) {
  return db
    .select()
    .from(organization_paid_seat_coverage)
    .where(eq(organization_paid_seat_coverage.organization_id, organizationId));
}

describe('paid seat coverage projection', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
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
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      invoice_stripe_id: secondInvoiceId,
      status: 'active',
      stripe_event_version: NEWER_VERSION,
    });
    expect(new Date(rows[0]!.period_start).getTime()).toBe(secondStart * 1000);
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

    state.disputes.set(chargeId, [buildDispute('dp_open', 4_900, 'won', chargeId)]);
    await syncPaidSeatCoverageForInvoice({
      invoiceId,
      subscriptionStripeId: subscriptionId,
      eventVersion: 1_800_000_300,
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
        lines: [{ amount: 1_000, invoice_line_item: 'il_seat' }],
      }),
    ]);
    await handlePaidSeatCoverageCreditNoteEvent({
      creditNote: { invoice: invoiceId } as Stripe.CreditNote,
      eventCreated: 1_800_000_200,
      stripe,
    });
    expect((await coverageRows(organizationId))[0]).toMatchObject({
      status: 'active',
      net_paid_amount_cents: 3_900,
    });

    state.refunds.set(chargeId, [buildRefund('re_partial', 900)]);
    await handlePaidSeatCoverageChargeRefundEvent({
      invoice,
      eventCreated: 1_800_000_300,
      stripe,
    });
    expect((await coverageRows(organizationId))[0]).toMatchObject({
      status: 'active',
      net_paid_amount_cents: 3_000,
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
    await db
      .update(organizations)
      .set({ stripe_customer_id: 'cus_seat_dispute_handler' })
      .where(eq(organizations.id, organizationId));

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

  test('concurrent payment, revocation, and backfill writers cannot commit stale state', async () => {
    const organizationId = await createTestOrganization('Concurrent organization');
    const subscriptionId = 'sub_seat_concurrent';
    const invoiceId = 'in_seat_concurrent';
    const chargeId = 'ch_seat_concurrent';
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
        subscriptionStripeId: subscriptionId,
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
    await db.insert(organization_seats_purchases).values({
      organization_id: activeOrganizationId,
      subscription_stripe_id: subscriptionId,
      seat_count: 5,
      amount_usd: 49,
      starts_at: new Date(PERIOD_START * 1000).toISOString(),
      expires_at: new Date(PERIOD_END * 1000).toISOString(),
      subscription_status: 'active',
    });
    await db.insert(organization_seats_purchases).values({
      organization_id: staleOrganizationId,
      subscription_stripe_id: 'sub_backfill_ended',
      seat_count: 0,
      amount_usd: 0,
      starts_at: new Date(PERIOD_START * 1000).toISOString(),
      expires_at: new Date(PERIOD_END * 1000).toISOString(),
      subscription_status: 'ended',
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

  test('backfill removes coverage when the active subscription has no paid invoice covering now', async () => {
    const organizationId = await createTestOrganization('Backfill missing invoice organization');
    const subscriptionId = 'sub_backfill_no_invoice';
    await db.insert(organization_seats_purchases).values({
      organization_id: organizationId,
      subscription_stripe_id: subscriptionId,
      seat_count: 5,
      amount_usd: 49,
      starts_at: new Date(PERIOD_START * 1000).toISOString(),
      expires_at: new Date(PERIOD_END * 1000).toISOString(),
      subscription_status: 'active',
    });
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
});
