/**
 * Dependency-free canonical Kilo Pass tier values.
 *
 * Kept separate from purchase-presentation so consumers that only need the
 * tier vocabulary, such as the shared analytics event catalog, do not resolve
 * the organization-entitlement dependency that purchase-presentation imports.
 *
 * Wire contracts, persisted rows, and Stripe metadata use these exact strings.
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
