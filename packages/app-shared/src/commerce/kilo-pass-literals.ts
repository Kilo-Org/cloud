/**
 * Dependency-free canonical Kilo Pass literals shared by commerce helpers,
 * billing validation, and the analytics event catalog. Keep this module free
 * of imports so analytics, mobile, and browser extension bundles never pull
 * server or entitlement dependencies into their graphs.
 */

/**
 * Canonical Kilo Pass tier values. Wire contracts, persisted rows, and Stripe
 * metadata use these exact strings.
 */
export enum KiloPassTier {
  Tier19 = 'tier_19',
  Tier49 = 'tier_49',
  Tier199 = 'tier_199',
}

export const KILO_PASS_TIERS = [
  `${KiloPassTier.Tier19}`,
  `${KiloPassTier.Tier49}`,
  `${KiloPassTier.Tier199}`,
] as const;

/** String-literal form of the canonical tier enum for request and metadata contracts. */
export type KiloPassTierValue = `${KiloPassTier}`;

export enum KiloPassCadence {
  Monthly = 'monthly',
  Yearly = 'yearly',
}

export const KILO_PASS_CADENCES = [
  `${KiloPassCadence.Monthly}`,
  `${KiloPassCadence.Yearly}`,
] as const;

/** String-literal form of the canonical cadence enum for request and metadata contracts. */
export type KiloPassCadenceValue = `${KiloPassCadence}`;

export const KILO_PASS_PURCHASE_KINDS = ['initial', 'renewal', 'upgrade', 'unknown'] as const;
export type KiloPassPurchaseKind = (typeof KILO_PASS_PURCHASE_KINDS)[number];
