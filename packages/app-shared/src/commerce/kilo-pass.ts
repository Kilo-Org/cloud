/**
 * Canonical Kilo Pass catalog shared by the database schema types, workers,
 * web, and mobile. Platform-agnostic: no server-only or app-specific imports.
 */

export const KiloPassTier = {
  Tier19: 'tier_19',
  Tier49: 'tier_49',
  Tier199: 'tier_199',
} as const;

export type KiloPassTier = (typeof KiloPassTier)[keyof typeof KiloPassTier];

export const KiloPassCadence = {
  Monthly: 'monthly',
  Yearly: 'yearly',
} as const;

export type KiloPassCadence = (typeof KiloPassCadence)[keyof typeof KiloPassCadence];

/** Canonical tier order, matching the stored enum values and schema checks. */
export const KILO_PASS_TIERS = [
  KiloPassTier.Tier19,
  KiloPassTier.Tier49,
  KiloPassTier.Tier199,
] as const;

/** Canonical cadence order. */
export const KILO_PASS_CADENCES = [KiloPassCadence.Monthly, KiloPassCadence.Yearly] as const;

export const KILO_PASS_TIER_DISPLAY_NAMES = {
  tier_19: 'Starter',
  tier_49: 'Pro',
  tier_199: 'Expert',
} as const satisfies Record<KiloPassTier, string>;

export function getKiloPassTierDisplayName(tier: KiloPassTier): string {
  return KILO_PASS_TIER_DISPLAY_NAMES[tier];
}

export const KILO_PASS_CADENCE_DISPLAY_NAMES = {
  monthly: 'Monthly',
  yearly: 'Yearly',
} as const satisfies Record<KiloPassCadence, string>;

export function getKiloPassCadenceDisplayName(cadence: KiloPassCadence): string {
  return KILO_PASS_CADENCE_DISPLAY_NAMES[cadence];
}

export const KILO_PASS_YEARLY_MONTHLY_BONUS_PERCENT = 0.5;
export const KILO_PASS_MONTHLY_RAMP_BASE_BONUS_PERCENT = 0.05;
export const KILO_PASS_MONTHLY_RAMP_STEP_BONUS_PERCENT = 0.05;
export const KILO_PASS_MONTHLY_RAMP_CAP_BONUS_PERCENT = 0.4;
export const KILO_PASS_MONTHS_PER_YEAR = 12;

export type KiloPassTierConfig = {
  monthlyPriceUsd: number;
  monthlyBaseBonusPercent: number;
  monthlyStepBonusPercent: number;
  monthlyCapBonusPercent: number;
};

export const KILO_PASS_TIER_CONFIG = {
  tier_19: {
    monthlyPriceUsd: 19,
    monthlyBaseBonusPercent: KILO_PASS_MONTHLY_RAMP_BASE_BONUS_PERCENT,
    monthlyStepBonusPercent: KILO_PASS_MONTHLY_RAMP_STEP_BONUS_PERCENT,
    monthlyCapBonusPercent: KILO_PASS_MONTHLY_RAMP_CAP_BONUS_PERCENT,
  },
  tier_49: {
    monthlyPriceUsd: 49,
    monthlyBaseBonusPercent: KILO_PASS_MONTHLY_RAMP_BASE_BONUS_PERCENT,
    monthlyStepBonusPercent: KILO_PASS_MONTHLY_RAMP_STEP_BONUS_PERCENT,
    monthlyCapBonusPercent: KILO_PASS_MONTHLY_RAMP_CAP_BONUS_PERCENT,
  },
  tier_199: {
    monthlyPriceUsd: 199,
    monthlyBaseBonusPercent: KILO_PASS_MONTHLY_RAMP_BASE_BONUS_PERCENT,
    monthlyStepBonusPercent: KILO_PASS_MONTHLY_RAMP_STEP_BONUS_PERCENT,
    monthlyCapBonusPercent: KILO_PASS_MONTHLY_RAMP_CAP_BONUS_PERCENT,
  },
} satisfies Record<KiloPassTier, KiloPassTierConfig>;

export function getKiloPassYearlyPriceUsd(tier: KiloPassTier): number {
  return KILO_PASS_TIER_CONFIG[tier].monthlyPriceUsd * KILO_PASS_MONTHS_PER_YEAR;
}
