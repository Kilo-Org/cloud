export const OSS_SPONSORSHIP_TIERS = [1, 2, 3] as const;

export type OssSponsorshipTier = (typeof OSS_SPONSORSHIP_TIERS)[number];

export const OSS_SPONSORSHIP_TIER_CONFIG = {
  1: { name: 'Premier', seats: 25, seatValue: 48000 },
  2: { name: 'Growth', seats: 15, seatValue: 27000 },
  3: { name: 'Seed', seats: 5, seatValue: 9000 },
} as const satisfies Record<OssSponsorshipTier, { name: string; seats: number; seatValue: number }>;

export function isOssSponsorshipTier(value: number): value is OssSponsorshipTier {
  return OSS_SPONSORSHIP_TIERS.some(tier => tier === value);
}

export function getOssSponsorshipTierName(tier: number | null): string | null {
  return tier !== null && isOssSponsorshipTier(tier)
    ? OSS_SPONSORSHIP_TIER_CONFIG[tier].name
    : null;
}
