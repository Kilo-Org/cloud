export const MAX_OSS_MONTHLY_CREDITS_DOLLARS = 10_000;

export const OSS_TIERS = [1, 2, 3] as const;

export type OssTier = (typeof OSS_TIERS)[number];

export type OssTierConfig = {
  name: string;
  allowsCredits: boolean;
};

export const OSS_TIER_CONFIG: Record<OssTier, OssTierConfig> = {
  1: { name: 'Premier', allowsCredits: true },
  2: { name: 'Growth', allowsCredits: true },
  3: { name: 'Seed', allowsCredits: false },
};

export function isOssTier(value: unknown): value is OssTier {
  return typeof value === 'number' && (OSS_TIERS as readonly number[]).includes(value);
}

export function getOssTierName(tier: number | null | undefined): string {
  return isOssTier(tier) ? OSS_TIER_CONFIG[tier].name : 'Unknown';
}

export function ossTierAllowsCredits(tier: OssTier): boolean {
  return OSS_TIER_CONFIG[tier].allowsCredits;
}

export function normalizeOssCreditsForTier(tier: OssTier, credits: number): number {
  return ossTierAllowsCredits(tier) && credits > 0 ? credits : 0;
}

export function isSafeOssGitHubUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'github.com' || parsed.hostname === 'www.github.com')
    );
  } catch {
    return false;
  }
}
