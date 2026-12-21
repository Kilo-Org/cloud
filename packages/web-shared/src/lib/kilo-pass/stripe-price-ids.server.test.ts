import { describe, expect, test } from '@jest/globals';

import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  getKiloPassPriceMetadataForId,
  getKnownStripePriceIdsForKiloPass,
  getStripePriceIdForKiloPass,
} from '@kilocode/web-shared/lib/kilo-pass/stripe-price-ids.server';

const expectedEntries = [
  {
    tier: KiloPassTier.Tier19,
    cadence: KiloPassCadence.Monthly,
    envKey: 'STRIPE_KILO_PASS_TIER_19_MONTHLY_PRICE_ID',
  },
  {
    tier: KiloPassTier.Tier19,
    cadence: KiloPassCadence.Yearly,
    envKey: 'STRIPE_KILO_PASS_TIER_19_YEARLY_PRICE_ID',
  },
  {
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Monthly,
    envKey: 'STRIPE_KILO_PASS_TIER_49_MONTHLY_PRICE_ID',
  },
  {
    tier: KiloPassTier.Tier49,
    cadence: KiloPassCadence.Yearly,
    envKey: 'STRIPE_KILO_PASS_TIER_49_YEARLY_PRICE_ID',
  },
  {
    tier: KiloPassTier.Tier199,
    cadence: KiloPassCadence.Monthly,
    envKey: 'STRIPE_KILO_PASS_TIER_199_MONTHLY_PRICE_ID',
  },
  {
    tier: KiloPassTier.Tier199,
    cadence: KiloPassCadence.Yearly,
    envKey: 'STRIPE_KILO_PASS_TIER_199_YEARLY_PRICE_ID',
  },
] as const;

describe('Kilo Pass Stripe price IDs', () => {
  test('maps every tier/cadence to its configured price in order and back again', () => {
    const expectedPriceIds = expectedEntries.map(entry => process.env[entry.envKey]!);

    expect(getKnownStripePriceIdsForKiloPass()).toEqual(expectedPriceIds);

    for (const [index, entry] of expectedEntries.entries()) {
      const priceId = getStripePriceIdForKiloPass({
        tier: entry.tier,
        cadence: entry.cadence,
      });
      expect(priceId).toBe(expectedPriceIds[index]);
      expect(getKiloPassPriceMetadataForId(priceId)).toEqual({
        tier: entry.tier,
        cadence: entry.cadence,
      });
    }
  });

  test('returns null metadata for missing or unknown price IDs', () => {
    expect(getKiloPassPriceMetadataForId(null)).toBeNull();
    expect(getKiloPassPriceMetadataForId(undefined)).toBeNull();
    expect(getKiloPassPriceMetadataForId('')).toBeNull();
    expect(getKiloPassPriceMetadataForId('price_unknown')).toBeNull();
    // Inherited Object.prototype keys must not resolve as known prices.
    expect(getKiloPassPriceMetadataForId('toString')).toBeNull();
    expect(getKiloPassPriceMetadataForId('constructor')).toBeNull();
    expect(getKiloPassPriceMetadataForId('__proto__')).toBeNull();
  });

  test('reads the env var at call time and throws when unset', () => {
    const envKey = 'STRIPE_KILO_PASS_TIER_199_YEARLY_PRICE_ID';
    const previousValue = process.env[envKey];
    delete process.env[envKey];

    try {
      expect(() =>
        getStripePriceIdForKiloPass({
          tier: KiloPassTier.Tier199,
          cadence: KiloPassCadence.Yearly,
        })
      ).toThrow(`Missing required env var: ${envKey}`);
    } finally {
      process.env[envKey] = previousValue;
    }
  });

  test('throws for an unsupported tier/cadence combination', () => {
    expect(() =>
      getStripePriceIdForKiloPass({
        tier: 'unsupported' as KiloPassTier,
        cadence: KiloPassCadence.Yearly,
      })
    ).toThrow('Unsupported Kilo Pass tier/cadence: unsupported/yearly');
  });
});
