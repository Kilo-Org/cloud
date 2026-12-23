import { describe, expect, jest, test } from '@jest/globals';
import type Stripe from 'stripe';
import type * as RefundAllocationModule from '@kilocode/web-shared/lib/service-fees/refund-allocation';
import type * as PaidSeatCoverageModule from '@kilocode/web-shared/lib/organizations/paid-seat-coverage';
import {
  SEAT_PRICE_IDS,
  SEAT_PRODUCT_IDS,
} from '@kilocode/web-shared/lib/organizations/stripe-seat-line-items';
import {
  SERVICE_FEE_METADATA_TYPE,
  SERVICE_FEE_VERSION,
} from '@kilocode/web-shared/lib/service-fees/constants';
import {
  buildServiceFeeRefundAllocationMetadata,
  isCountedRefund,
} from '@kilocode/web-shared/lib/service-fees/refund-allocation';
import {
  evaluatePaidSeatCoverage,
  getSeatServicePeriodSeconds,
  getSeatSubscriptionOrganizationId,
  isSeatSubscriptionInvoice,
  type PaidSeatCoverageChargeRefundEvidence,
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
  period?: { start: number; end: number };
  metadata?: Stripe.Metadata;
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
    metadata: options.metadata ?? {},
    parent: null,
    period: options.period ?? { start: periodStart, end: periodEnd },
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
    id: 'il_pass',
    amount: 2_000,
    quantity: 1,
    priceId: otherPriceId,
    productId: otherProductId,
    ...overrides,
  });
}

function serviceFeeLine(amount = 500): Stripe.InvoiceLineItem {
  return invoiceLine({
    id: 'il_service_fee',
    amount,
    quantity: 1,
    priceId: 'price_service_fee',
    productId: 'prod_service_fee',
    metadata: {
      type: SERVICE_FEE_METADATA_TYPE,
      serviceFeeVersion: SERVICE_FEE_VERSION,
      serviceFeeAssessmentKey: 'invoice:test_fee',
    },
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

function refund(
  id: string,
  amount: number,
  status = 'succeeded',
  metadata?: Stripe.Metadata
): Stripe.Refund {
  return {
    id,
    object: 'refund',
    amount,
    status,
    ...(metadata ? { metadata } : {}),
  } as unknown as Stripe.Refund;
}

function feeOnlyRefund(id: string, feeMinor: number): Stripe.Refund {
  return refund(
    id,
    feeMinor,
    'succeeded',
    buildServiceFeeRefundAllocationMetadata({ productMinor: 0, feeMinor })
  );
}

function dispute(
  id: string,
  amount: number,
  status: Stripe.Dispute.Status,
  balanceTransactions: Array<{ amount?: number; net?: number }> = []
): Stripe.Dispute {
  return {
    id,
    object: 'dispute',
    amount,
    status,
    balance_transactions: balanceTransactions,
  } as unknown as Stripe.Dispute;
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
  paymentEvidenceComplete?: boolean;
  chargeRefunds?: PaidSeatCoverageChargeRefundEvidence[];
}) {
  return evaluatePaidSeatCoverage({
    invoice: paidInvoice(input.invoice),
    invoiceLines: input.lines ?? [paidSeatLine()],
    subscription: seatSubscription(input.subscription),
    refunds: input.refunds ?? [],
    disputes: input.disputes ?? [],
    creditNotes: input.creditNotes ?? [],
    paymentEvidenceComplete: input.paymentEvidenceComplete,
    chargeRefunds: input.chargeRefunds,
  });
}

describe('seat subscription helpers', () => {
  test('recognizes seat subscription metadata types including the organization Kilo Pass add-on', () => {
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
        seatSubscription({ metadata: { type: 'kilo-pass-org', organizationId: 'org_1' } })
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
    const kiloPassAddOnInvoice = paidInvoice({
      parent: {
        type: 'subscription_details',
        quote_details: null,
        subscription_details: {
          subscription: 'sub_seat',
          metadata: { type: 'kilo-pass-org', organizationId: 'org_seat' },
        },
      } as Stripe.Invoice['parent'],
    });
    expect(isSeatSubscriptionInvoice(kiloPassAddOnInvoice)).toBe(true);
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

describe('getSeatServicePeriodSeconds', () => {
  test('uses the paid seat line service period instead of the invoice header period', () => {
    const serviceStart = periodStart + 60;
    const serviceEnd = serviceStart + 30 * 24 * 60 * 60;
    expect(
      getSeatServicePeriodSeconds([
        paidSeatLine({ id: 'il_seat', period: { start: serviceStart, end: serviceEnd } }),
        addonLine({ id: 'il_pass', period: { start: serviceStart, end: serviceEnd } }),
      ])
    ).toEqual({ start: serviceStart, end: serviceEnd });
  });

  test('ignores fully discounted promotional seat line periods when paid seat lines exist', () => {
    const discountedPromo = invoiceLine({
      id: 'il_promo_discounted',
      amount: 1_000,
      discountAmount: 1_000,
      priceId: 'price_promo',
      productId: seatProductId,
      period: { start: periodStart - 1000, end: periodEnd + 1000 },
    });
    const paidLine = paidSeatLine({
      id: 'il_seat',
      period: { start: periodStart, end: periodEnd },
    });
    expect(getSeatServicePeriodSeconds([paidLine, discountedPromo])).toEqual({
      start: periodStart,
      end: periodEnd,
    });
  });

  test('ignores promotional seat line periods when paid seat lines exist', () => {
    const promo = invoiceLine({
      id: 'il_promo',
      amount: 0,
      priceId: 'price_promo',
      productId: seatProductId,
      period: { start: periodStart + 1000, end: periodStart + 2000 },
    });
    const paidLine = paidSeatLine({
      id: 'il_seat',
      period: { start: periodStart, end: periodEnd },
    });
    expect(getSeatServicePeriodSeconds([paidLine, promo])).toEqual({
      start: periodStart,
      end: periodEnd,
    });
  });
});

describe('evaluatePaidSeatCoverage', () => {
  test('activates coverage for recognized paid seat lines', () => {
    const result = evaluate({
      invoice: { amount_paid: 6_500 },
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

  test('uses the paid seat service period when the invoice header period ends at renewal service start', () => {
    const renewalStart = periodEnd;
    const renewalEnd = renewalStart + 30 * 24 * 60 * 60;
    const result = evaluate({
      invoice: { period_start: periodEnd, period_end: periodEnd },
      lines: [
        paidSeatLine({
          id: 'il_renewal',
          amount: 4_900,
          quantity: 5,
          period: { start: renewalStart, end: renewalEnd },
        }),
      ],
    });
    expect(result).toMatchObject({
      status: 'active',
      periodStart: new Date(renewalStart * 1000).toISOString(),
      periodEnd: new Date(renewalEnd * 1000).toISOString(),
    });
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

  test('accepts mixed Kilo Pass add-on subscriptions and qualifies only paid seat lines', () => {
    const result = evaluate({
      subscription: {
        metadata: { type: 'kilo-pass-org', organizationId: 'org_seat' },
      },
      invoice: {
        parent: {
          type: 'subscription_details',
          quote_details: null,
          subscription_details: {
            subscription: 'sub_seat',
            metadata: { type: 'kilo-pass-org', organizationId: 'org_seat' },
          },
        } as Stripe.Invoice['parent'],
        amount_paid: 6_900,
      },
      lines: [paidSeatLine({ amount: 4_900, quantity: 5 }), addonLine({ amount: 2_000 })],
    });
    expect(result).toMatchObject({
      status: 'active',
      paidSeatQuantity: 5,
      netPaidAmountCents: 4_900,
    });

    const addOnOnly = evaluate({
      subscription: {
        metadata: { type: 'kilo-pass-org', organizationId: 'org_seat' },
      },
      invoice: {
        parent: {
          type: 'subscription_details',
          quote_details: null,
          subscription_details: {
            subscription: 'sub_seat',
            metadata: { type: 'kilo-pass-org', organizationId: 'org_seat' },
          },
        } as Stripe.Invoice['parent'],
        amount_paid: 2_000,
      },
      lines: [addonLine({ amount: 2_000 })],
    });
    expect(addOnOnly).toMatchObject({
      status: 'revoked',
      paidSeatQuantity: 0,
      netPaidAmountCents: 0,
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
      paidSeatQuantity: 0,
      netPaidAmountCents: 0,
    });
  });

  test('requires positive settled payment and excludes fully discounted seat quantities', () => {
    const zeroSettlement = evaluate({
      invoice: { amount_paid: 0 },
      lines: [paidSeatLine({ amount: 4_900, quantity: 5 })],
    });
    expect(zeroSettlement).toMatchObject({
      status: 'revoked',
      revokedReason: 'no_settled_payment',
      paidSeatQuantity: 0,
      netPaidAmountCents: 0,
    });

    const addOnPaymentOnly = evaluate({
      invoice: { amount_paid: 2_000 },
      lines: [
        paidSeatLine({ id: 'il_seat', amount: 4_900, quantity: 5, discountAmount: 4_900 }),
        addonLine({ amount: 2_000 }),
      ],
    });
    expect(addOnPaymentOnly).toMatchObject({
      status: 'revoked',
      paidSeatQuantity: 0,
      netPaidAmountCents: 0,
    });
  });

  test('determines settled seat payment before refunds when account credit reduces the invoice payment', () => {
    const accountCreditInvoice = {
      invoice: { amount_paid: 2_000 },
      lines: [paidSeatLine({ amount: 10_000, quantity: 5 })],
    };
    expect(evaluate(accountCreditInvoice)).toMatchObject({
      status: 'active',
      netPaidAmountCents: 2_000,
      paidSeatQuantity: 5,
    });
    expect(
      evaluate({
        ...accountCreditInvoice,
        refunds: [refund('re_account_credit', 2_000)],
      })
    ).toMatchObject({
      status: 'revoked',
      netPaidAmountCents: 0,
      paidSeatQuantity: 0,
    });
  });

  test('revokes ambiguous mixed-invoice settlement with an unattributed invoice-level credit', () => {
    const result = evaluate({
      lines: [
        paidSeatLine({ id: 'il_seat', amount: 4_900 }),
        addonLine({ id: 'il_addon', amount: 2_000 }),
      ],
      invoice: { amount_paid: 2_000 },
    });
    expect(result).toMatchObject({
      status: 'revoked',
      revokedReason: 'unattributed_payment_reduction',
      netPaidAmountCents: 0,
      paidSeatQuantity: 0,
    });
  });

  test('excludes fully credited seat lines from the remaining paid seat quantity', () => {
    const creditNoteOnFirstLine = evaluate({
      invoice: { amount_paid: 7_800 },
      lines: [
        paidSeatLine({ id: 'il_seat_a', amount: 4_900, quantity: 5 }),
        paidSeatLine({ id: 'il_seat_b', amount: 2_900, quantity: 2 }),
      ],
      creditNotes: [
        creditNote({
          id: 'cn_line_a',
          amount: 4_900,
          lines: [{ amount: 4_900, invoice_line_item: 'il_seat_a' }],
        }),
      ],
    });
    expect(creditNoteOnFirstLine).toMatchObject({
      status: 'active',
      netPaidAmountCents: 2_900,
      paidSeatQuantity: 2,
    });

    const lineCreditOnFirstLine = evaluate({
      invoice: { amount_paid: 2_900 },
      lines: [
        paidSeatLine({
          id: 'il_seat_a',
          amount: 4_900,
          quantity: 5,
          pretaxCredits: [
            {
              amount: 4_900,
              type: 'credit_balance_transaction',
              credit_balance_transaction: 'cbt_line_a',
            },
          ],
        }),
        paidSeatLine({ id: 'il_seat_b', amount: 2_900, quantity: 2 }),
      ],
    });
    expect(lineCreditOnFirstLine).toMatchObject({
      status: 'active',
      netPaidAmountCents: 2_900,
      paidSeatQuantity: 2,
    });
  });

  test('revokes coverage when payment evidence is incomplete', () => {
    expect(evaluate({ paymentEvidenceComplete: false })).toMatchObject({
      status: 'revoked',
      revokedReason: 'payment_evidence_incomplete',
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
      invoice: { amount_paid: 2_900 },
    });
    expect(result).toMatchObject({
      status: 'active',
      paidSeatQuantity: 2,
      netPaidAmountCents: 2_900,
    });
    expect(evaluate({ lines: [promotional], invoice: { amount_paid: 0 } })).toMatchObject({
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
      evaluate({
        invoice: { period_start: periodEnd, period_end: periodStart },
        lines: [
          paidSeatLine({
            period: { start: periodEnd, end: periodStart },
          }),
        ],
      })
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

  test('uses discounted credit note line credits', () => {
    const result = evaluate({
      creditNotes: [
        creditNote({
          id: 'cn_discounted',
          amount: 1_000,
          lines: [
            {
              amount: 1_000,
              discount_amount: 300,
              invoice_line_item: 'il_seat',
            },
          ],
        }),
      ],
    });
    expect(result).toMatchObject({
      status: 'active',
      netPaidAmountCents: 4_200,
    });
  });

  test('keeps seat-only pre-payment credit active with the correct net amount', () => {
    const result = evaluate({
      invoice: { amount_paid: 4_000 },
      lines: [paidSeatLine({ amount: 10_000, quantity: 5 })],
      creditNotes: [
        creditNote({
          id: 'cn_pre_payment',
          amount: 6_000,
          type: 'pre_payment',
          pre_payment_amount: 6_000,
          post_payment_amount: 0,
          lines: [{ amount: 6_000, invoice_line_item: 'il_seat' }],
        }),
      ],
    });
    expect(result).toMatchObject({
      status: 'active',
      netPaidAmountCents: 4_000,
      paidSeatQuantity: 5,
    });
  });

  test('attributes pre-payment credits to referenced seat or non-seat lines on mixed invoices', () => {
    const mixedLines = [
      paidSeatLine({ id: 'il_seat', amount: 4_900, quantity: 5 }),
      addonLine({ id: 'il_addon', amount: 2_000 }),
    ];

    const seatPreCredit = evaluate({
      lines: mixedLines,
      invoice: { amount_paid: 5_900 },
      creditNotes: [
        creditNote({
          id: 'cn_pre_seat',
          amount: 1_000,
          type: 'pre_payment',
          pre_payment_amount: 1_000,
          post_payment_amount: 0,
          lines: [{ amount: 1_000, invoice_line_item: 'il_seat' }],
        }),
      ],
    });
    expect(seatPreCredit).toMatchObject({
      status: 'active',
      netPaidAmountCents: 3_900,
      paidSeatQuantity: 5,
    });

    const addonPreCredit = evaluate({
      lines: mixedLines,
      invoice: { amount_paid: 5_900 },
      creditNotes: [
        creditNote({
          id: 'cn_pre_addon',
          amount: 1_000,
          type: 'pre_payment',
          pre_payment_amount: 1_000,
          post_payment_amount: 0,
          lines: [{ amount: 1_000, invoice_line_item: 'il_addon' }],
        }),
      ],
    });
    expect(addonPreCredit).toMatchObject({
      status: 'active',
      netPaidAmountCents: 4_900,
      paidSeatQuantity: 5,
    });
  });

  test('deducts post-payment credit after settlement', () => {
    const result = evaluate({
      creditNotes: [
        creditNote({
          id: 'cn_post_payment',
          amount: 1_000,
          type: 'post_payment',
          pre_payment_amount: 0,
          post_payment_amount: 1_000,
          lines: [{ amount: 1_000, invoice_line_item: 'il_seat' }],
        }),
      ],
    });
    expect(result).toMatchObject({
      status: 'active',
      netPaidAmountCents: 3_900,
      paidSeatQuantity: 5,
    });
  });

  test('revokes unattributable mixed-invoice credit notes', () => {
    const splitMixed = evaluate({
      lines: [
        paidSeatLine({ id: 'il_seat', amount: 4_900, quantity: 5 }),
        addonLine({ id: 'il_addon', amount: 2_000 }),
      ],
      invoice: { amount_paid: 6_900 },
      creditNotes: [
        creditNote({
          id: 'cn_split_mixed',
          amount: 3_000,
          pre_payment_amount: 1_000,
          post_payment_amount: 2_000,
          lines: [
            { amount: 1_500, invoice_line_item: 'il_seat' },
            { amount: 1_500, invoice_line_item: 'il_addon' },
          ],
        }),
      ],
    });
    expect(splitMixed).toMatchObject({
      status: 'revoked',
      revokedReason: 'unattributed_payment_reduction',
    });

    const noLineReferences = evaluate({
      lines: [
        paidSeatLine({ id: 'il_seat', amount: 4_900, quantity: 5 }),
        addonLine({ id: 'il_addon', amount: 2_000 }),
      ],
      invoice: { amount_paid: 5_900 },
      creditNotes: [
        creditNote({
          id: 'cn_no_refs',
          amount: 1_000,
          pre_payment_amount: 1_000,
          post_payment_amount: 0,
          lines: [{ amount: 1_000 }],
        }),
      ],
    });
    expect(noLineReferences).toMatchObject({
      status: 'revoked',
      revokedReason: 'unattributed_payment_reduction',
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

  test('applies the unlinked remainder of a partially linked refund', () => {
    const linkedSeatCredit = creditNote({
      id: 'cn_partial_link',
      amount: 400,
      refunds: [{ refund: 're_1', amount_refunded: 400 }],
      lines: [{ amount: 400, invoice_line_item: 'il_seat' }],
    });
    expect(
      evaluate({
        refunds: [refund('re_1', 1_000)],
        creditNotes: [linkedSeatCredit],
      })
    ).toMatchObject({
      status: 'active',
      netPaidAmountCents: 3_900,
    });

    expect(
      evaluate({
        lines: [
          paidSeatLine({ id: 'il_seat', amount: 4_900 }),
          addonLine({ id: 'il_addon', amount: 2_000 }),
        ],
        invoice: { amount_paid: 6_900 },
        refunds: [refund('re_1', 1_000)],
        creditNotes: [linkedSeatCredit],
      })
    ).toMatchObject({
      status: 'revoked',
      revokedReason: 'unattributed_payment_reduction',
    });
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

  test.each([
    ['succeeded', true],
    ['pending', true],
    ['failed', false],
    ['canceled', false],
    ['requires_action', false],
  ] as const)(
    'counts standalone %s refunds exactly when isCountedRefund accepts them',
    (status, counted) => {
      const standaloneRefund = refund(`re_${status}`, 1_000, status);
      expect(isCountedRefund(standaloneRefund)).toBe(counted);
      const result = evaluate({ refunds: [standaloneRefund] });
      expect(result).toMatchObject({
        status: 'active',
        netPaidAmountCents: counted ? 3_900 : 4_900,
      });
    }
  );

  test('delegates standalone refund status filtering to isCountedRefund', () => {
    jest.isolateModules(() => {
      jest.doMock('@kilocode/web-shared/lib/service-fees/refund-allocation', () => {
        const actual = jest.requireActual<typeof RefundAllocationModule>(
          '@kilocode/web-shared/lib/service-fees/refund-allocation'
        );
        return { ...actual, isCountedRefund: () => false };
      });
      const isolatedCoverage = jest.requireActual<typeof PaidSeatCoverageModule>(
        '@kilocode/web-shared/lib/organizations/paid-seat-coverage'
      );
      const result = isolatedCoverage.evaluatePaidSeatCoverage({
        invoice: paidInvoice(),
        invoiceLines: [paidSeatLine()],
        subscription: seatSubscription(),
        refunds: [refund('re_succeeded', 1_000, 'succeeded')],
        disputes: [],
        creditNotes: [],
      });
      expect(result).toMatchObject({ status: 'active', netPaidAmountCents: 4_900 });
    });
    jest.dontMock('@kilocode/web-shared/lib/service-fees/refund-allocation');
  });

  test('excludes a verified fee-only refund from standalone seat reductions on a mixed invoice', () => {
    const feeRefund = feeOnlyRefund('re_fee_only', 500);
    const result = evaluate({
      lines: [paidSeatLine({ id: 'il_seat', amount: 10_000, quantity: 5 }), serviceFeeLine(500)],
      invoice: { amount_paid: 10_500 },
      refunds: [feeRefund],
      chargeRefunds: [
        {
          charge: { id: 'ch_fee_only', amount: 10_500, amount_refunded: 500 },
          refunds: [feeRefund],
        },
      ],
    });
    expect(result).toMatchObject({
      status: 'active',
      paidSeatQuantity: 5,
      netPaidAmountCents: 10_000,
    });
  });

  test('revokes coverage for an unverified refund on a mixed seat and fee invoice', () => {
    const unverifiedRefund = refund('re_unverified', 500);
    const result = evaluate({
      lines: [paidSeatLine({ id: 'il_seat', amount: 10_000, quantity: 5 }), serviceFeeLine(500)],
      invoice: { amount_paid: 10_500 },
      refunds: [unverifiedRefund],
      chargeRefunds: [
        {
          charge: { id: 'ch_unverified', amount: 10_500, amount_refunded: 500 },
          refunds: [unverifiedRefund],
        },
      ],
    });
    expect(result).toMatchObject({
      status: 'revoked',
      revokedReason: 'unattributed_payment_reduction',
    });
  });

  test('revokes coverage for an over-cap fee refund on a mixed seat and fee invoice', () => {
    const overCapRefund = feeOnlyRefund('re_over_cap', 600);
    const result = evaluate({
      lines: [paidSeatLine({ id: 'il_seat', amount: 10_000, quantity: 5 }), serviceFeeLine(500)],
      invoice: { amount_paid: 10_600 },
      refunds: [overCapRefund],
      chargeRefunds: [
        {
          charge: { id: 'ch_over_cap', amount: 10_600, amount_refunded: 600 },
          refunds: [overCapRefund],
        },
      ],
    });
    expect(result).toMatchObject({
      status: 'revoked',
      revokedReason: 'unattributed_payment_reduction',
    });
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

  test('keeps coverage revoked while disputed funds remain withdrawn after a win', () => {
    expect(
      evaluate({
        disputes: [dispute('dp_1', 4_900, 'won', [{ amount: -4_900 }])],
      })
    ).toMatchObject({
      status: 'revoked',
      revokedReason: 'dispute_funds_withdrawn',
      netPaidAmountCents: 0,
    });

    expect(
      evaluate({
        disputes: [dispute('dp_1', 4_900, 'won', [{ amount: -4_900 }, { amount: 4_900 }])],
      })
    ).toMatchObject({
      status: 'active',
      netPaidAmountCents: 4_900,
    });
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
