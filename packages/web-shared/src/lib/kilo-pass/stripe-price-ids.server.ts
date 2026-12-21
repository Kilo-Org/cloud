import 'server-only';

import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';

type KiloPassPriceMetadata = { tier: KiloPassTier; cadence: KiloPassCadence };

type KiloPassPriceConfigEntry = KiloPassPriceMetadata & { envKey: string };

function requireEnvVariable(key: string): string {
  const value = getEnvVariable(key);
  if (!value) {
    throw new Error(`Missing required env var: ${key}`);
  }
  return value;
}

const kiloPassPriceConfig = [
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
] as const satisfies readonly KiloPassPriceConfigEntry[];

const priceIdMetadata = new Map<string, KiloPassPriceMetadata>();
for (const entry of kiloPassPriceConfig) {
  priceIdMetadata.set(requireEnvVariable(entry.envKey), {
    tier: entry.tier,
    cadence: entry.cadence,
  });
}

export function getKnownStripePriceIdsForKiloPass(): readonly string[] {
  return [...priceIdMetadata.keys()];
}

export function getKiloPassPriceMetadataForId(
  priceId: string | null | undefined
): KiloPassPriceMetadata | null {
  if (!priceId) return null;
  return priceIdMetadata.get(priceId) ?? null;
}

export function getStripePriceIdForKiloPass(params: {
  tier: KiloPassTier;
  cadence: KiloPassCadence;
}): string {
  const { tier, cadence } = params;
  const entry = kiloPassPriceConfig.find(
    candidate => candidate.tier === tier && candidate.cadence === cadence
  );

  if (!entry) {
    throw new Error(`Unsupported Kilo Pass tier/cadence: ${tier}/${cadence}`);
  }
  return requireEnvVariable(entry.envKey);
}
