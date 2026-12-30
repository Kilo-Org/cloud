export const MAX_OSS_MONTHLY_CREDITS_DOLLARS = 10_000;

export const OSS_TIERS = [1, 2, 3] as const;

export type OssTier = (typeof OSS_TIERS)[number];

export const OSS_SPONSORSHIP_SORT_FIELDS = [
  'organizationName',
  'email',
  'hasKiloAccount',
  'hasGitHubIntegration',
  'hasCodeReviewsEnabled',
  'isOnboardingComplete',
  'hasCompletedCodeReview',
  'hasKiloClawInstance',
  'lastCodeReviewDate',
  'tier',
  'monthlyCreditsUsd',
  'createdAt',
] as const;

export type OssSponsorshipSortField = (typeof OSS_SPONSORSHIP_SORT_FIELDS)[number];

export type OssSponsorshipSortDirection = 'asc' | 'desc';

export type OssSponsorshipListFilters = {
  search?: string;
  tier?: OssTier;
  hasKiloAccount?: 'yes' | 'no';
  hasGitHubIntegration?: 'yes' | 'no';
  hasCodeReviewsEnabled?: 'yes' | 'no';
  isOnboardingComplete?: 'yes' | 'no';
  sortField?: OssSponsorshipSortField;
  sortDirection?: OssSponsorshipSortDirection;
};
export function serializeOssSponsorshipListFilters(
  filters: OssSponsorshipListFilters
): URLSearchParams {
  const params = new URLSearchParams();
  for (const key of [
    'search',
    'tier',
    'hasKiloAccount',
    'hasGitHubIntegration',
    'hasCodeReviewsEnabled',
    'isOnboardingComplete',
    'sortField',
    'sortDirection',
  ] as const) {
    const value = filters[key];
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  return params;
}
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
