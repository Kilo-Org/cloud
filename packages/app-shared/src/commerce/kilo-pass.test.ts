import { describe, expect, it } from 'vitest';

import {
  getKiloPassCadenceDisplayName,
  getKiloPassTierDisplayName,
  getKiloPassYearlyPriceUsd,
  KILO_PASS_CADENCES,
  KILO_PASS_TIER_CONFIG,
  KILO_PASS_TIER_DISPLAY_NAMES,
  KILO_PASS_TIERS,
  KiloPassCadence,
  KiloPassTier,
} from './kilo-pass';

describe('Kilo Pass catalog', () => {
  it('keeps canonical tier and cadence order matching the stored enum values', () => {
    expect(KILO_PASS_TIERS).toEqual(['tier_19', 'tier_49', 'tier_199']);
    expect(KILO_PASS_CADENCES).toEqual(['monthly', 'yearly']);
  });

  it('defines personal pricing for every tier with yearly equal to twelve monthly payments', () => {
    expect(Object.keys(KILO_PASS_TIER_CONFIG).sort()).toEqual([...KILO_PASS_TIERS].sort());

    for (const tier of KILO_PASS_TIERS) {
      expect(getKiloPassYearlyPriceUsd(tier)).toBe(
        KILO_PASS_TIER_CONFIG[tier].monthlyPriceUsd * 12
      );
    }

    expect(KILO_PASS_TIER_CONFIG[KiloPassTier.Tier19].monthlyPriceUsd).toBe(19);
    expect(KILO_PASS_TIER_CONFIG[KiloPassTier.Tier49].monthlyPriceUsd).toBe(49);
    expect(KILO_PASS_TIER_CONFIG[KiloPassTier.Tier199].monthlyPriceUsd).toBe(199);
  });

  it('maps every tier and cadence to its public display name', () => {
    expect(Object.keys(KILO_PASS_TIER_DISPLAY_NAMES).sort()).toEqual([...KILO_PASS_TIERS].sort());
    expect(getKiloPassTierDisplayName(KiloPassTier.Tier19)).toBe('Starter');
    expect(getKiloPassTierDisplayName(KiloPassTier.Tier49)).toBe('Pro');
    expect(getKiloPassTierDisplayName(KiloPassTier.Tier199)).toBe('Expert');
    expect(getKiloPassCadenceDisplayName(KiloPassCadence.Monthly)).toBe('Monthly');
    expect(getKiloPassCadenceDisplayName(KiloPassCadence.Yearly)).toBe('Yearly');
  });
});
