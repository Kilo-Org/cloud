import { describe, expect, test } from '@jest/globals';
import type Stripe from 'stripe';

import { getKnownStripePriceIdsForKiloPass } from '@kilocode/web-shared/lib/kilo-pass/stripe-price-ids.server';
import {
  SERVICE_FEE_METADATA_TYPE,
  SERVICE_FEE_RATE_BASIS_POINTS,
  SERVICE_FEE_VERSION,
} from '@kilocode/web-shared/lib/service-fees/constants';
import { buildServiceFeeLineMetadata } from '@kilocode/web-shared/lib/service-fees/stripe-lines';
import {
  classifyKiloPassInvoice,
  invoiceLooksLikeKiloPassByPriceId,
  invoiceLooksLikeOrganizationKiloPass,
} from './stripe-invoice-classifier.server';

const KILO_PASS_PRICE_ID = getKnownStripePriceIdsForKiloPass()[0]!;

function invoiceWithLines(
  lines: Array<{
    priceId?: string;
    metadata?: Stripe.Metadata;
  }>
): Stripe.Invoice {
  return {
    lines: {
      data: lines.map((line, index) => ({
        id: `il_${index}`,
        metadata: line.metadata ?? {},
        pricing: line.priceId
          ? {
              price_details: { price: line.priceId },
            }
          : null,
      })),
    },
  } as unknown as Stripe.Invoice;
}

describe('organization Kilo Pass invoice classifier', () => {
  const organizationMetadata = {
    type: 'kilo-pass-org',
    organizationId: 'org_123',
    kiloUserId: 'user_123',
    tier: 'tier_19',
    cadence: 'monthly',
  };

  test('classifies explicit organization metadata before shared personal price fallback', () => {
    const invoice = {
      parent: { subscription_details: { metadata: organizationMetadata } },
    };
    expect(invoiceLooksLikeOrganizationKiloPass(invoice as never)).toBe(true);
  });

  test('organization metadata wins over a shared personal Kilo Pass price line', () => {
    const invoice = {
      ...invoiceWithLines([{ priceId: KILO_PASS_PRICE_ID }]),
      parent: { subscription_details: { metadata: organizationMetadata } },
    };
    expect(classifyKiloPassInvoice(invoice as never)).toBe('organization');
  });
});

describe('personal Kilo Pass invoice classifier', () => {
  test('recognizes a known Kilo Pass price before any later fee line', () => {
    expect(
      invoiceLooksLikeKiloPassByPriceId(
        invoiceWithLines([
          { priceId: KILO_PASS_PRICE_ID },
          {
            priceId: 'price_service_fee',
            metadata: buildServiceFeeLineMetadata('checkout:kilo-pass-fee'),
          },
        ])
      )
    ).toBe(true);
  });

  test('classifies metadata-only personal Kilo Pass invoices without a known price line', () => {
    const invoice = {
      ...invoiceWithLines([{ priceId: 'price_other' }]),
      parent: {
        subscription_details: {
          metadata: {
            type: 'kilo-pass',
            kiloUserId: 'user_123',
            tier: 'tier_19',
            cadence: 'monthly',
          },
        },
      },
    };
    expect(classifyKiloPassInvoice(invoice as never)).toBe('personal');
  });

  test('returns null for invoices unrelated to Kilo Pass', () => {
    expect(classifyKiloPassInvoice(invoiceWithLines([{ priceId: 'price_other' }]))).toBeNull();
    expect(
      classifyKiloPassInvoice({
        ...invoiceWithLines([{ priceId: 'price_other' }]),
        parent: {
          subscription_details: {
            metadata: { type: 'kilo-pass', kiloUserId: 'user_123', tier: 'bad', cadence: 'bad' },
          },
        },
      } as never)
    ).toBeNull();
  });

  test('ignores service-fee lines before known Kilo Pass price evidence', () => {
    const feeOnlyReusingKnownPrice = invoiceWithLines([
      {
        priceId: KILO_PASS_PRICE_ID,
        metadata: {
          type: SERVICE_FEE_METADATA_TYPE,
          serviceFeeVersion: SERVICE_FEE_VERSION,
          serviceFeeAssessmentKey: 'checkout:kilo-pass-fee',
          serviceFeeRateBasisPoints: String(SERVICE_FEE_RATE_BASIS_POINTS),
        },
      },
    ]);

    expect(invoiceLooksLikeKiloPassByPriceId(feeOnlyReusingKnownPrice)).toBe(false);
    expect(
      invoiceLooksLikeKiloPassByPriceId(
        invoiceWithLines([
          {
            priceId: 'price_service_fee',
            metadata: buildServiceFeeLineMetadata('checkout:kilo-pass-fee'),
          },
        ])
      )
    ).toBe(false);
    expect(invoiceLooksLikeKiloPassByPriceId(invoiceWithLines([{ priceId: 'price_other' }]))).toBe(
      false
    );
  });
});
