import { describe, expect, test } from '@jest/globals';
import type Stripe from 'stripe';

import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { getKiloPassPriceMetadataFromInvoice } from '@kilocode/web-shared/lib/kilo-pass/stripe-handlers-metadata';
import { getStripePriceIdForKiloPass } from '@kilocode/web-shared/lib/kilo-pass/stripe-price-ids.server';

function makeInvoice(lines: Array<{ priceId: string; amount: number }>): Stripe.Invoice {
  return {
    lines: {
      data: lines.map(line => ({
        amount: line.amount,
        pricing: { price_details: { price: line.priceId } },
      })),
    },
  } as unknown as Stripe.Invoice;
}

function priceId(tier: KiloPassTier, cadence: KiloPassCadence): string {
  return getStripePriceIdForKiloPass({ tier, cadence });
}

describe('getKiloPassPriceMetadataFromInvoice', () => {
  test('resolves the new lower tier on a mid-cycle downgrade with a larger proration credit', () => {
    const invoice = makeInvoice([
      { priceId: priceId(KiloPassTier.Tier49, KiloPassCadence.Monthly), amount: -40 },
      { priceId: priceId(KiloPassTier.Tier19, KiloPassCadence.Monthly), amount: 19 },
    ]);

    expect(getKiloPassPriceMetadataFromInvoice(invoice)).toEqual({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      priceId: priceId(KiloPassTier.Tier19, KiloPassCadence.Monthly),
    });
  });

  test('resolves the new tier on a cadence change with a larger proration credit', () => {
    const invoice = makeInvoice([
      { priceId: priceId(KiloPassTier.Tier199, KiloPassCadence.Monthly), amount: -150 },
      { priceId: priceId(KiloPassTier.Tier49, KiloPassCadence.Yearly), amount: 490 },
    ]);

    expect(getKiloPassPriceMetadataFromInvoice(invoice)?.tier).toBe(KiloPassTier.Tier49);
    expect(getKiloPassPriceMetadataFromInvoice(invoice)?.cadence).toBe(KiloPassCadence.Yearly);
  });

  test('resolves the new tier on an upgrade', () => {
    const invoice = makeInvoice([
      { priceId: priceId(KiloPassTier.Tier19, KiloPassCadence.Monthly), amount: -12.5 },
      { priceId: priceId(KiloPassTier.Tier49, KiloPassCadence.Monthly), amount: 49 },
    ]);

    expect(getKiloPassPriceMetadataFromInvoice(invoice)).toEqual({
      tier: KiloPassTier.Tier49,
      cadence: KiloPassCadence.Monthly,
      priceId: priceId(KiloPassTier.Tier49, KiloPassCadence.Monthly),
    });
  });

  test('resolves a $0 trial invoice', () => {
    const invoice = makeInvoice([
      { priceId: priceId(KiloPassTier.Tier19, KiloPassCadence.Monthly), amount: 0 },
    ]);

    expect(getKiloPassPriceMetadataFromInvoice(invoice)).toEqual({
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      priceId: priceId(KiloPassTier.Tier19, KiloPassCadence.Monthly),
    });
  });

  test('returns null for a credit-only invoice', () => {
    const invoice = makeInvoice([
      { priceId: priceId(KiloPassTier.Tier49, KiloPassCadence.Monthly), amount: -49 },
    ]);

    expect(getKiloPassPriceMetadataFromInvoice(invoice)).toBeNull();
  });

  test('ignores lines without a recognized Kilo Pass price ID', () => {
    const invoice = makeInvoice([
      { priceId: 'price_service_fee', amount: 100 },
      { priceId: priceId(KiloPassTier.Tier19, KiloPassCadence.Monthly), amount: 19 },
    ]);

    expect(getKiloPassPriceMetadataFromInvoice(invoice)?.tier).toBe(KiloPassTier.Tier19);

    const nonKiloPassInvoice = makeInvoice([{ priceId: 'price_service_fee', amount: 100 }]);
    expect(getKiloPassPriceMetadataFromInvoice(nonKiloPassInvoice)).toBeNull();
  });
});
