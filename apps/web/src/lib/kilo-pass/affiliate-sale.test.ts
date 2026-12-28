import { beforeEach, describe, expect, test } from '@jest/globals';
import type Stripe from 'stripe';

import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import type * as afterResponseModule from '@/lib/after-response';
import type * as affiliateEventsModule from '@/lib/impact/affiliate-events';

// Use global `jest.mock` so SWC hoists it before the static import below.
jest.mock('@/lib/impact/affiliate-events', () => {
  const actual = jest.requireActual<typeof affiliateEventsModule>('@/lib/impact/affiliate-events');
  return {
    __esModule: true,
    ...actual,
    enqueueAffiliateEventForUser: jest.fn(async () => null),
  };
});

jest.mock('@/lib/after-response', () => ({
  __esModule: true,
  runAfterResponse: jest.fn(async (work: () => Promise<void>) => {
    await work();
  }),
}));

import { enqueueKiloPassAffiliateSaleForInvoice } from '@/lib/kilo-pass/affiliate-sale';

const enqueueAffiliateEventForUser = jest.mocked(
  jest.requireMock<typeof affiliateEventsModule>('@/lib/impact/affiliate-events')
    .enqueueAffiliateEventForUser
);
const runAfterResponseMock = jest.mocked(
  jest.requireMock<typeof afterResponseModule>('@/lib/after-response').runAfterResponse
);

function makeInvoice(params: {
  id: string;
  amountPaid: number;
  currency?: string;
  paidAt?: number;
  promotionCode?: string;
}): Stripe.Invoice {
  return {
    id: params.id,
    object: 'invoice',
    amount_paid: params.amountPaid,
    currency: params.currency ?? 'usd',
    status_transitions: {
      paid_at: params.paidAt ?? 1_767_830_400,
    },
    discounts: params.promotionCode
      ? [
          {
            id: 'di_test',
            object: 'discount',
            promotion_code: {
              id: 'promo_test',
              object: 'promotion_code',
              code: params.promotionCode,
            },
          },
        ]
      : [],
    payments: {
      object: 'list',
      has_more: false,
      url: `/v1/invoices/${params.id}/payments`,
      data: [
        {
          id: 'inpay_test',
          object: 'invoice_payment',
          status: 'paid',
          payment: {
            type: 'charge',
            charge: 'ch_affiliate_test',
          },
        },
      ],
    },
  } as unknown as Stripe.Invoice;
}

describe('enqueueKiloPassAffiliateSaleForInvoice', () => {
  beforeEach(() => {
    enqueueAffiliateEventForUser.mockReset();
    enqueueAffiliateEventForUser.mockResolvedValue(null);
    runAfterResponseMock.mockReset();
    runAfterResponseMock.mockImplementation(async (work: () => Promise<void>) => {
      await work();
    });
  });

  test('reports explicit productAmountMinor and never the invoice gross', async () => {
    const invoice = makeInvoice({
      id: 'in_affiliate_product',
      amountPaid: 5_145,
      currency: 'eur',
      promotionCode: 'SAVE20',
    });

    await enqueueKiloPassAffiliateSaleForInvoice({
      eventId: 'evt_affiliate_product',
      invoice,
      stripe: {} as Stripe,
      context: {
        userId: 'user_1',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
        itemSku: 'price_kilo_pass_tier_49_monthly',
      },
      productAmountMinor: 3_920,
    });

    expect(runAfterResponseMock).toHaveBeenCalledTimes(1);
    expect(enqueueAffiliateEventForUser).toHaveBeenCalledTimes(1);
    expect(enqueueAffiliateEventForUser).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user_1',
        provider: 'impact',
        eventType: 'sale',
        orderId: 'in_affiliate_product',
        amount: 39.2,
        currencyCode: 'eur',
        itemCategory: 'kilo-pass-tier-49-monthly',
        itemName: 'Kilo Pass Tier 49 Monthly',
        itemSku: 'price_kilo_pass_tier_49_monthly',
        promoCode: 'SAVE20',
        stripeChargeId: 'ch_affiliate_test',
      })
    );
    const reportedAmount = enqueueAffiliateEventForUser.mock.calls[0]?.[0]?.amount;
    expect(reportedAmount).not.toBe(invoice.amount_paid / 100);
  });

  test('zero productAmountMinor suppresses sale even when invoice.amount_paid is positive', async () => {
    await enqueueKiloPassAffiliateSaleForInvoice({
      eventId: 'evt_affiliate_zero_product',
      invoice: makeInvoice({
        id: 'in_affiliate_zero_product',
        amountPaid: 245,
      }),
      stripe: {} as Stripe,
      context: {
        userId: 'user_1',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
      },
      productAmountMinor: 0,
    });

    expect(runAfterResponseMock).not.toHaveBeenCalled();
    expect(enqueueAffiliateEventForUser).not.toHaveBeenCalled();
  });

  test('missing context suppresses sale without reading gross', async () => {
    await enqueueKiloPassAffiliateSaleForInvoice({
      eventId: 'evt_affiliate_missing_context',
      invoice: makeInvoice({
        id: 'in_affiliate_missing_context',
        amountPaid: 4_900,
      }),
      stripe: {} as Stripe,
      context: null,
      productAmountMinor: 4_900,
    });

    expect(runAfterResponseMock).not.toHaveBeenCalled();
    expect(enqueueAffiliateEventForUser).not.toHaveBeenCalled();
  });

  test('defers affiliate reporting work until after the response', async () => {
    const deferred: Array<() => Promise<void>> = [];
    runAfterResponseMock.mockImplementation(async (work: () => Promise<void>) => {
      deferred.push(work);
    });
    const retrieve = jest.fn();
    const invoice = makeInvoice({
      id: 'in_affiliate_deferred',
      amountPaid: 4_900,
      promotionCode: 'SAVE20',
    });

    await enqueueKiloPassAffiliateSaleForInvoice({
      eventId: 'evt_affiliate_deferred',
      invoice,
      stripe: { paymentIntents: { retrieve } } as unknown as Stripe,
      context: {
        userId: 'user_deferred',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
      },
      productAmountMinor: 4_900,
    });

    expect(runAfterResponseMock).toHaveBeenCalledTimes(1);
    expect(enqueueAffiliateEventForUser).not.toHaveBeenCalled();
    expect(retrieve).not.toHaveBeenCalled();
    expect(deferred).toHaveLength(1);

    await deferred[0]!();

    expect(enqueueAffiliateEventForUser).toHaveBeenCalledTimes(1);
    expect(enqueueAffiliateEventForUser).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user_deferred',
        dedupeKey: 'affiliate:impact:sale:in_affiliate_deferred',
        orderId: 'in_affiliate_deferred',
        amount: 49,
        currencyCode: 'usd',
        promoCode: 'SAVE20',
        stripeChargeId: 'ch_affiliate_test',
      })
    );
  });

  test('checks all inline charge IDs before falling back to Stripe recovery', async () => {
    const retrieve = jest.fn();
    const invoice = {
      ...makeInvoice({
        id: 'in_affiliate_inline_charge',
        amountPaid: 4_900,
      }),
      payments: {
        object: 'list',
        has_more: false,
        url: '/v1/invoices/in_affiliate_inline_charge/payments',
        data: [
          {
            id: 'inpay_intent',
            object: 'invoice_payment',
            status: 'paid',
            payment: {
              type: 'payment_intent',
              payment_intent: 'pi_needs_recovery',
            },
          },
          {
            id: 'inpay_charge',
            object: 'invoice_payment',
            status: 'paid',
            payment: {
              type: 'charge',
              charge: 'ch_inline_second',
            },
          },
        ],
      },
    } as unknown as Stripe.Invoice;

    await enqueueKiloPassAffiliateSaleForInvoice({
      eventId: 'evt_affiliate_inline_charge',
      invoice,
      stripe: { paymentIntents: { retrieve } } as unknown as Stripe,
      context: {
        userId: 'user_inline_charge',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
      },
      productAmountMinor: 4_900,
    });

    expect(retrieve).not.toHaveBeenCalled();
    expect(enqueueAffiliateEventForUser).toHaveBeenCalledWith(
      expect.objectContaining({
        stripeChargeId: 'ch_inline_second',
      })
    );
  });

  test('uses legacy invoice charge without calling Stripe payment intent recovery', async () => {
    const retrieve = jest.fn();
    const invoice = {
      ...makeInvoice({
        id: 'in_affiliate_legacy_charge',
        amountPaid: 4_900,
      }),
      charge: 'ch_legacy_invoice',
      payments: {
        object: 'list',
        has_more: false,
        url: '/v1/invoices/in_affiliate_legacy_charge/payments',
        data: [
          {
            id: 'inpay_intent',
            object: 'invoice_payment',
            status: 'paid',
            payment: {
              type: 'payment_intent',
              payment_intent: 'pi_needs_recovery',
            },
          },
        ],
      },
    } as unknown as Stripe.Invoice;

    await enqueueKiloPassAffiliateSaleForInvoice({
      eventId: 'evt_affiliate_legacy_charge',
      invoice,
      stripe: { paymentIntents: { retrieve } } as unknown as Stripe,
      context: {
        userId: 'user_legacy_charge',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Monthly,
      },
      productAmountMinor: 4_900,
    });

    expect(retrieve).not.toHaveBeenCalled();
    expect(enqueueAffiliateEventForUser).toHaveBeenCalledWith(
      expect.objectContaining({
        stripeChargeId: 'ch_legacy_invoice',
      })
    );
  });

  test('swallows scheduling failures without propagating', async () => {
    runAfterResponseMock.mockRejectedValueOnce(new Error('after() unavailable'));

    await expect(
      enqueueKiloPassAffiliateSaleForInvoice({
        eventId: 'evt_affiliate_schedule_failure',
        invoice: makeInvoice({
          id: 'in_affiliate_schedule_failure',
          amountPaid: 4_900,
        }),
        stripe: {} as Stripe,
        context: {
          userId: 'user_schedule_failure',
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Monthly,
        },
        productAmountMinor: 4_900,
      })
    ).resolves.toBeUndefined();
  });
});
