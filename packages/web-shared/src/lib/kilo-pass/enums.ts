import { KiloPassCadence, KiloPassIssuanceItemKind, KiloPassTier } from '@kilocode/db/schema-types';

export {
  KiloPassTier,
  KiloPassCadence,
  KiloPassPaymentProvider,
  KiloPassIssuanceSource,
  KiloPassIssuanceItemKind,
  KiloPassWelcomePromoPaymentFingerprintType,
  KiloPassWelcomePromoEligibilityReason,
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassScheduledChangeStatus,
} from '@kilocode/db/schema-types';

export const KILO_PASS_BONUS_LIKE_ITEM_KINDS = [
  KiloPassIssuanceItemKind.Bonus,
  KiloPassIssuanceItemKind.PromoFirstMonth50Pct,
  KiloPassIssuanceItemKind.ReferralBonus,
];

/** String-literal form of the canonical tier enum for request and metadata contracts. */
export type KiloPassTierValue = `${KiloPassTier}`;
/** String-literal form of the canonical cadence enum for request and metadata contracts. */
export type KiloPassCadenceValue = `${KiloPassCadence}`;

export function parseKiloPassTier(value: string | null | undefined): KiloPassTier | null {
  if (!value) return null;
  const tier = value as KiloPassTier;
  if (tier === KiloPassTier.Tier19) return KiloPassTier.Tier19;
  if (tier === KiloPassTier.Tier49) return KiloPassTier.Tier49;
  if (tier === KiloPassTier.Tier199) return KiloPassTier.Tier199;
  return null;
}

export function parseKiloPassCadence(value: string | null | undefined): KiloPassCadence | null {
  if (!value) return null;
  const cadence = value as KiloPassCadence;
  if (cadence === KiloPassCadence.Monthly) return KiloPassCadence.Monthly;
  if (cadence === KiloPassCadence.Yearly) return KiloPassCadence.Yearly;
  return null;
}
