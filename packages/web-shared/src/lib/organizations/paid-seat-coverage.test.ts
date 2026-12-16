import { describe, expect, test } from '@jest/globals';
import type Stripe from 'stripe';
import {
  SEAT_PRICE_IDS,
  SEAT_PRODUCT_IDS,
} from '@kilocode/web-shared/lib/organizations/stripe-seat-line-items';
import {
  evaluatePaidSeatCoverage,
  getSeatSubscriptionOrganizationId,
  isSeatSubscriptionInvoice,
  type PaidSeatCoverageCreditNote,
} from '@kilocode/web-shared/lib/organizations/paid-seat-coverage';

const seatProductId = [...SEAT_PRODUCT_IDS][0]!;
const seatPriceId = [...SEAT_PRICE_IDS][0]!;
const otherProductId = 'prod_addon';
const otherPriceId = 'price_addon';
const periodStart = 1_700_000_000;
const periodEnd = periodStart + 30 * 24 * 60 * 60;

type LineOptions = {
  id: string;
  amount: number;
  quantity?: number;
  priceId?: string | null;
  productId?: string | null;
  discountAmount?: number;
  pretaxCredits?: Stripe.InvoiceLineItem['pretax_credit_amounts'];
};

function invoiceLine(options: LineOptions): Stripe.InvoiceLineItem {
  return {
    id: options.id,
    object: 'line_item',
    amount: options.amount,
    currency: 'usd',
    description: null,
    discount_amounts: options.discountAmount
      ? [{ amount: options.discountAmount, discount: 'di_line' }]
      : [],
    discountable: true,
    discounts: [],
    invoice: 'in_paid',
    livemode: false,
    metadata: {},
    parent: null,
    period: { start: periodStart, end: periodEnd },
    pretax_credit_amounts: options.pretaxCredits ?? [],
    pricing:
      options.priceId || options.productId
        ? {
            type: 'price_details',
            price_details: {
              price: options.priceId ?? otherPriceId,
              product: options.productId ?? otherProductId,
            },
            unit_amount_decimal: null,
          }
        : null,
    quantity: options.quantity ?? 1,
    subtotal: options.amount,
    subscription: 'sub_seat',
    taxes: null,
  } as unknown as Stripe.InvoiceLineItem;
}

function paidSeatLine(overrides: Partial<LineOptions> = {}): Stripe.InvoiceLineItem {
  return invoiceLine({
    id: 'il_seat',
    amount: 4_900,
    quantity: 5,
    priceId: seatPriceId,
    productId: seatProductId,
    ...overrides,
  });
}

function addonLine(overrides: Partial<LineOptions> = {}): Stripe.InvoiceLineItem {
  return invoiceLine({
    id: 'il_addon',
    amount: 2_000,
    quantity: 1,
    priceId: otherPriceId,
    productId: otherProductId,
    ...overrides,
  });
}

function seatSubscription(overrides: Partial<Stripe.Subscription> = {}): Stripe.Subscription {
  return {
    id: 'sub_seat',
    object: 'subscription',
    status: 'active',
    ended_at: null,
    metadata: { type: 'seats', organizationId: 'org_seat' },
    ...overrides,
  } as unknown as Stripe.Subscription;
}

function paidInvoice(overrides: Partial<Stripe.Invoice> = {}): Stripe.Invoice {
  return {
    id: 'in_paid',
    object: 'invoice',
    amount_paid: 4_900,
    currency: 'usd',
    created: periodStart,
    period_start: periodStart,
    period_end: periodEnd,
    status: 'paid',
    parent: {
      type: 'subscription_details',
      quote_details: null,
      subscription_details: {
        subscription: 'sub_seat',
        metadata: { type: 'seats', organizationId: 'org_seat' },
      },
    },
    ...overrides,
  } as unknown as Stripe.Invoice;
}

function refund(id: string, amount: number, status = 'succeeded'): Stripe.Refund {
  return { id, object: 'refund', amount, status } as unknown as Stripe.Refund;
}

function dispute(id: string, amount: number, status: Stripe.Dispute.Status): Stripe.Dispute {
  return { id, object: 'dispute', amount, status } as unknown as Stripe.Dispute;
}

function creditNote(
  overrides: Partial<PaidSeatCoverageCreditNote> = {}
): PaidSeatCoverageCreditNote {
  return {
    id: 'cn_1',
    status: 'issued',
    amount: 1_000,
    refunds: [],
    lines: [],
    ...overrides,
  };
}

function evaluate(input: {
  lines?: Stripe.InvoiceLineItem[];
  invoice?: Partial<Stripe.Invoice>;
  subscription?: Partial<Stripe.Subscription>;
  refunds?: Stripe.Refund[];
  disputes?: Stripe.Dispute[];
  creditNotes?: PaidSeatCoverageCreditNote[];
}) {
  return evaluatePaidSeatCoverage({
    invoice: paidInvoice(input.invoice),
    invoiceLines: input.lines ?? [paidSeatLine()],
    subscription: seatSubscription(input.subscription),
    refunds: input.refunds ?? [],
    disputes: input.disputes ?? [],
    creditNotes: input.creditNotes ?? [],
  });
}

describe('seat subscription helpers', () => {
  test('recognizes seat subscription metadata types', () => {
    expect(
      getSeatSubscriptionOrganizationId(
        seatSubscription({ metadata: { type: 'seats', organizationId: 'org_1' } })
      )
    ).toBe('org_1');
    expect(
      getSeatSubscriptionOrganizationId(
        seatSubscription({ metadata: { type: 'stripe-checkout-seats', organizationId: 'org_1' } })
      )
    ).toBe('org_1');
    expect(
      getSeatSubscriptionOrganizationId(
        seatSubscription({ metadata: { type: 'organization_seats', organizationId: 'org_1' } })
      )
    ).toBe('org_1');
    expect(
      getSeatSubscriptionOrganizationId(
        seatSubscription({ metadata: { type: 'kilo-pass', organizationId: 'org_1' } })
      )
    ).toBeNull();
    expect(
      getSeatSubscriptionOrganizationId(seatSubscription({ metadata: { type: 'seats' } }))
    ).toBeNull();
  });

  test('recognizes a seat subscription invoice from its parent metadata', () => {
    expect(isSeatSubscriptionInvoice(paidInvoice())).toBe(true);
    expect(
      isSeatSubscriptionInvoice(
        paidInvoice({
          parent: {
            type: 'subscription_details',
            quote_details: null,
            subscription_details: {
              subscription: 'sub_1',
              metadata: { type: 'kilo-pass' },
            },
          } as Stripe.Invoice['parent'],
        })
      )
    ).toBe(false);
  });
});

describe('evaluatePaidSeatCoverage', () => {
  test('activates coverage for recognized paid seat lines', () => {
    const result = evaluate({
      lines: [
        paidSeatLine({ id: 'il_1', amount: 2_900, quantity: 2 }),
        paidSeatLine({ id: 'il_2', amount: 3_600, quantity: 3 }),
      ],
    });
    expect(result).toMatchObject({
      organizationId: 'org_seat',
      subscriptionStripeId: 'sub_seat',
      invoiceStripeId: 'in_paid',
      paidSeatQuantity: 5,
      netPaidAmountCents: 6_500,
      subscriptionStatus: 'active',
      status: 'active',
      revokedReason: null,
    });
    expect(result?.periodStart).toBe(new Date(periodStart * 1000).toISOString());
    expect(result?.periodEnd).toBe(new Date(periodEnd * 1000).toISOString());
  });

  test('rejects unrecognized subscriptions and mismatched invoices', () => {
    expect(
      evaluatePaidSeatCoverage({
        invoice: paidInvoice(),
        invoiceLines: [paidSeatLine()],
        subscription: seatSubscription({
          metadata: { type: 'kilo-pass', organizationId: 'org_seat' },
        }),
        refunds: [],
        disputes: [],
        creditNotes: [],
      })
    ).toBeNull();
    expect(
      evaluatePaidSeatCoverage({
        invoice: paidInvoice({
          parent: {
            type: 'subscription_details',
            quote_details: null,
            subscription_details: {
              subscription: 'sub_other',
              metadata: { type: 'seats', organizationId: 'org_seat' },
            },
          } as Stripe.Invoice['parent'],
        }),
        invoiceLines: [paidSeatLine()],
        subscription: seatSubscription(),
        refunds: [],
        disputes: [],
        creditNotes: [],
      })
    ).toBeNull();
  });

  test('revokes coverage when the paid amount covers only add-ons', () => {
    const result = evaluate({
      lines: [addonLine({ amount: 5_000 })],
      invoice: { amount_paid: 5_000 },
    });
    expect(result).toMatchObject({
      status: 'revoked',
      revokedReason: 'no_paid_seats',
      paidSeatQuantity: 0,
      netPaidAmountCents: 0,
    });
  });

  test('excludes add-ons from mixed invoices', () => {
    const result = evaluate({
      lines: [paidSeatLine({ amount: 4_900, quantity: 5 }), addonLine({ amount: 2_000 })],
      invoice: { amount_paid: 6_900 },
    });
    expect(result).toMatchObject({
      status: 'active',
      paidSeatQuantity: 5,
      netPaidAmountCents: 4_900,
    });
  });

  test('subtracts seat line discounts and credit grants', () => {
    const result = evaluate({
      lines: [
        paidSeatLine({
          amount: 4_900,
          quantity: 5,
          discountAmount: 400,
          pretaxCredits: [
            {
              amount: 1_000,
              type: 'credit_balance_transaction',
              credit_balance_transaction: 'cbt_1',
            },
          ],
        }),
      ],
    });
    expect(result).toMatchObject({
      status: 'active',
      paidSeatQuantity: 5,
      netPaidAmountCents: 3_500,
    });
  });

  test('revokes coverage when discounts and credits leave zero net payment', () => {
    const result = evaluate({
      lines: [paidSeatLine({ amount: 4_900, quantity: 5, discountAmount: 4_900 })],
    });
    expect(result).toMatchObject({
      status: 'revoked',
      revokedReason: 'zero_net_paid_amount',
      netPaidAmountCents: 0,
    });
  });

  test('excludes promotional seat lines from paid seat quantity and allows mixed paid and promotional coverage', () => {
    const promotional = invoiceLine({
      id: 'il_promo',
      amount: 0,
      quantity: 3,
      priceId: 'price_promo',
      productId: seatProductId,
    });
    const result = evaluate({
      lines: [paidSeatLine({ amount: 2_900, quantity: 2 }), promotional],
    });
    expect(result).toMatchObject({
      status: 'active',
      paidSeatQuantity: 2,
      netPaidAmountCents: 2_900,
    });
    expect(evaluate({ lines: [promotional] })).toMatchObject({
      status: 'revoked',
      paidSeatQuantity: 0,
      netPaidAmountCents: 0,
    });
  });

  test('revokes unpaid, void, draft, and uncollectible invoices', () => {
    for (const status of ['open', 'draft', 'void', 'uncollectible'] as const) {
      expect(evaluate({ invoice: { status } })).toMatchObject({
        status: 'revoked',
        revokedReason: 'invoice_not_paid',
      });
    }
  });

  test('revokes inactive and ended subscriptions', () => {
    for (const status of [
      'trialing',
      'past_due',
      'canceled',
      'unpaid',
      'paused',
      'incomplete',
      'incomplete_expired',
    ] as const) {
      expect(evaluate({ subscription: { status } })).toMatchObject({
        status: 'revoked',
        revokedReason: 'subscription_inactive',
      });
    }
    expect(evaluate({ subscription: { ended_at: periodStart } })).toMatchObject({
      status: 'revoked',
      revokedReason: 'subscription_inactive',
    });
  });

  test('revokes invalid periods', () => {
    expect(
      evaluate({ invoice: { period_start: periodEnd, period_end: periodStart } })
    ).toMatchObject({
      status: 'revoked',
      revokedReason: 'invalid_period',
    });
  });

  test('allocates partial credit notes through invoice line references', () => {
    const result = evaluate({
      lines: [
        paidSeatLine({ id: 'il_seat', amount: 4_900 }),
        addonLine({ id: 'il_addon', amount: 2_000 }),
      ],
      invoice: { amount_paid: 6_900 },
      creditNotes: [
        creditNote({
          id: 'cn_seat',
          amount: 1_200,
          lines: [{ amount: 1_200, invoice_line_item: 'il_seat' }],
        }),
        creditNote({
          id: 'cn_addon',
          amount: 500,
          lines: [{ amount: 500, invoice_line_item: 'il_addon' }],
        }),
      ],
    });
    expect(result).toMatchObject({
      status: 'active',
      netPaidAmountCents: 3_700,
    });
  });

  test('allocates unattributed credits on a pure seat invoice to seat lines', () => {
    const result = evaluate({
      creditNotes: [
        creditNote({
          id: 'cn_custom',
          amount: 1_000,
          lines: [{ amount: 1_000 }],
        }),
      ],
    });
    expect(result).toMatchObject({
      status: 'active',
      netPaidAmountCents: 3_900,
    });
  });

  test('revokes coverage for ambiguous partial credits on mixed invoices', () => {
    const result = evaluate({
      lines: [
        paidSeatLine({ id: 'il_seat', amount: 4_900 }),
        addonLine({ id: 'il_addon', amount: 2_000 }),
      ],
      invoice: { amount_paid: 6_900 },
      creditNotes: [
        creditNote({
          id: 'cn_custom',
          amount: 1_000,
          lines: [{ amount: 1_000 }],
        }),
      ],
    });
    expect(result).toMatchObject({
      status: 'revoked',
      revokedReason: 'unattributed_payment_reduction',
    });
  });

  test('revokes coverage when credit notes fully credit the seat lines', () => {
    const result = evaluate({
      creditNotes: [
        creditNote({
          id: 'cn_full',
          amount: 4_900,
          lines: [{ amount: 4_900, invoice_line_item: 'il_seat' }],
        }),
      ],
    });
    expect(result).toMatchObject({
      status: 'revoked',
      revokedReason: 'zero_net_paid_amount',
      netPaidAmountCents: 0,
    });
  });

  test('ignores void credit notes', () => {
    const result = evaluate({
      creditNotes: [
        creditNote({
          id: 'cn_void',
          status: 'void',
          amount: 4_900,
          lines: [{ amount: 4_900, invoice_line_item: 'il_seat' }],
        }),
      ],
    });
    expect(result).toMatchObject({ status: 'active', netPaidAmountCents: 4_900 });
  });

  test('does not double-count a refund linked to an issued credit note', () => {
    const result = evaluate({
      refunds: [refund('re_1', 1_000)],
      creditNotes: [
        creditNote({
          id: 'cn_1',
          amount: 1_000,
          refunds: [{ refund: 're_1' }],
          lines: [{ amount: 1_000, invoice_line_item: 'il_seat' }],
        }),
      ],
    });
    expect(result).toMatchObject({ status: 'active', netPaidAmountCents: 3_900 });
  });

  test('allocates partial standalone refunds on pure seat invoices', () => {
    const result = evaluate({
      refunds: [
        refund('re_1', 1_000),
        refund('re_pending', 500, 'pending'),
        refund('re_failed', 900, 'failed'),
      ],
    });
    expect(result).toMatchObject({ status: 'active', netPaidAmountCents: 3_400 });
  });

  test('revokes coverage for full refunds and ambiguous partial refunds on mixed invoices', () => {
    expect(evaluate({ refunds: [refund('re_full', 4_900)] })).toMatchObject({
      status: 'revoked',
      revokedReason: 'zero_net_paid_amount',
      netPaidAmountCents: 0,
    });

    const mixedPartial = evaluate({
      lines: [
        paidSeatLine({ id: 'il_seat', amount: 4_900 }),
        addonLine({ id: 'il_addon', amount: 2_000 }),
      ],
      invoice: { amount_paid: 6_900 },
      refunds: [refund('re_partial', 1_000)],
    });
    expect(mixedPartial).toMatchObject({
      status: 'revoked',
      revokedReason: 'unattributed_payment_reduction',
    });

    const mixedFull = evaluate({
      lines: [
        paidSeatLine({ id: 'il_seat', amount: 4_900 }),
        addonLine({ id: 'il_addon', amount: 2_000 }),
      ],
      invoice: { amount_paid: 6_900 },
      refunds: [refund('re_full', 6_900)],
    });
    expect(mixedFull).toMatchObject({
      status: 'revoked',
      revokedReason: 'zero_net_paid_amount',
      netPaidAmountCents: 0,
    });
  });

  test('revokes coverage for open and lost disputes while favorable disputes keep coverage', () => {
    for (const status of [
      'needs_response',
      'under_review',
      'warning_needs_response',
      'lost',
    ] as const) {
      const result = evaluate({ disputes: [dispute('dp_1', 4_900, status)] });
      expect(result?.status).toBe('revoked');
      expect(result?.netPaidAmountCents).toBe(0);
    }
    for (const status of ['won', 'prevented', 'warning_closed'] as const) {
      expect(evaluate({ disputes: [dispute('dp_1', 4_900, status)] })).toMatchObject({
        status: 'active',
        netPaidAmountCents: 4_900,
      });
    }
  });

  test('restores coverage after a won dispute only when the authoritative invoice is still paid', () => {
    expect(evaluate({ disputes: [dispute('dp_1', 4_900, 'won')] })).toMatchObject({
      status: 'active',
    });
    expect(
      evaluate({
        disputes: [dispute('dp_1', 4_900, 'won')],
        invoice: { status: 'open' },
      })
    ).toMatchObject({ status: 'revoked' });
  });

  test('revokes coverage when an open dispute has withdrawn funds alongside a paid invoice', () => {
    const result = evaluate({
      disputes: [dispute('dp_1', 2_000, 'under_review')],
      invoice: { amount_paid: 4_900 },
    });
    expect(result).toMatchObject({
      status: 'revoked',
      revokedReason: 'dispute_open',
      netPaidAmountCents: 2_900,
    });
  });
});
