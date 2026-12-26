import { KiloPassCadence, KiloPassTier } from './kilo-pass-literals';

export {
  KILO_PASS_CADENCES,
  KILO_PASS_PURCHASE_KINDS,
  KiloPassCadence,
  type KiloPassCadenceValue,
  type KiloPassPurchaseKind,
} from './kilo-pass-literals';

export type KiloPassTierConfig = {
  displayName: string;
  monthlyPriceUsd: number;
  monthlyBaseBonusPercent: number;
  monthlyStepBonusPercent: number;
  monthlyCapBonusPercent: number;
};

export const KILO_PASS_YEARLY_MONTHLY_BONUS_PERCENT = 0.5;
export const KILO_PASS_MONTHLY_RAMP_BASE_BONUS_PERCENT = 0.05;
export const KILO_PASS_MONTHLY_RAMP_STEP_BONUS_PERCENT = 0.05;
export const KILO_PASS_MONTHLY_RAMP_CAP_BONUS_PERCENT = 0.4;

export const KILO_PASS_TIER_CONFIG = {
  [KiloPassTier.Tier19]: {
    displayName: 'Starter',
    monthlyPriceUsd: 19,
    monthlyBaseBonusPercent: KILO_PASS_MONTHLY_RAMP_BASE_BONUS_PERCENT,
    monthlyStepBonusPercent: KILO_PASS_MONTHLY_RAMP_STEP_BONUS_PERCENT,
    monthlyCapBonusPercent: KILO_PASS_MONTHLY_RAMP_CAP_BONUS_PERCENT,
  },
  [KiloPassTier.Tier49]: {
    displayName: 'Pro',
    monthlyPriceUsd: 49,
    monthlyBaseBonusPercent: KILO_PASS_MONTHLY_RAMP_BASE_BONUS_PERCENT,
    monthlyStepBonusPercent: KILO_PASS_MONTHLY_RAMP_STEP_BONUS_PERCENT,
    monthlyCapBonusPercent: KILO_PASS_MONTHLY_RAMP_CAP_BONUS_PERCENT,
  },
  [KiloPassTier.Tier199]: {
    displayName: 'Expert',
    monthlyPriceUsd: 199,
    monthlyBaseBonusPercent: KILO_PASS_MONTHLY_RAMP_BASE_BONUS_PERCENT,
    monthlyStepBonusPercent: KILO_PASS_MONTHLY_RAMP_STEP_BONUS_PERCENT,
    monthlyCapBonusPercent: KILO_PASS_MONTHLY_RAMP_CAP_BONUS_PERCENT,
  },
} satisfies Record<KiloPassTier, KiloPassTierConfig>;

export const getKiloPassTierDisplayName = (tier: KiloPassTier): string =>
  KILO_PASS_TIER_CONFIG[tier].displayName;

export const KILO_PASS_ORDERED_TIERS: readonly KiloPassTier[] = Object.freeze(
  (Object.keys(KILO_PASS_TIER_CONFIG) as KiloPassTier[]).sort(
    (a, b) => KILO_PASS_TIER_CONFIG[a].monthlyPriceUsd - KILO_PASS_TIER_CONFIG[b].monthlyPriceUsd
  )
);

export const KILO_PASS_ORDERED_CADENCES: readonly KiloPassCadence[] = Object.freeze(
  Object.values(KiloPassCadence)
);

export const computeKiloPassMonthlyRampBonusPercent = (
  tier: KiloPassTier,
  streakMonths: number
): number => {
  const config = KILO_PASS_TIER_CONFIG[tier];
  const nMinus1 = streakMonths - 1;
  const uncapped = config.monthlyBaseBonusPercent + config.monthlyStepBonusPercent * nMinus1;

  return Math.min(config.monthlyCapBonusPercent, uncapped);
};
