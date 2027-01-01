import * as z from 'zod';
import { isOssTier, type OssTier } from '@kilocode/organization-entitlement';

export { OSS_TIERS, isOssTier } from '@kilocode/organization-entitlement';
export type { OssTier } from '@kilocode/organization-entitlement';

export const MAX_OSS_MONTHLY_CREDITS_DOLLARS = 10_000;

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

export const ossTierSchema = z.custom<OssTier>(isOssTier, { message: 'Invalid OSS tier' });

export const ossSponsorshipListFiltersSchema = z.object({
  search: z.string().trim().optional(),
  tier: ossTierSchema.optional(),
  hasKiloAccount: z.enum(['yes', 'no']).optional(),
  hasGitHubIntegration: z.enum(['yes', 'no']).optional(),
  hasCodeReviewsEnabled: z.enum(['yes', 'no']).optional(),
  isOnboardingComplete: z.enum(['yes', 'no']).optional(),
  sortField: z.enum(OSS_SPONSORSHIP_SORT_FIELDS).default('createdAt'),
  sortDirection: z.enum(['asc', 'desc']).default('desc'),
});

export type OssSponsorshipListFilters = z.input<typeof ossSponsorshipListFiltersSchema>;

export const OSS_SPONSORSHIP_LIST_FILTER_KEYS = Object.keys(
  ossSponsorshipListFiltersSchema.shape
) as (keyof typeof ossSponsorshipListFiltersSchema.shape)[];

export function serializeOssSponsorshipListFilters(
  filters: OssSponsorshipListFilters
): URLSearchParams {
  const params = new URLSearchParams();
  for (const key of OSS_SPONSORSHIP_LIST_FILTER_KEYS) {
    const value = filters[key];
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  return params;
}

export function parseOssSponsorshipListFilters(
  searchParams: URLSearchParams
):
  | { ok: true; filters: z.output<typeof ossSponsorshipListFiltersSchema> }
  | { ok: false; error: string } {
  const raw: Record<string, unknown> = {};
  for (const key of OSS_SPONSORSHIP_LIST_FILTER_KEYS) {
    switch (key) {
      case 'search':
        raw[key] = searchParams.get(key)?.trim() || undefined;
        break;
      case 'tier': {
        const value = searchParams.get(key);
        raw[key] = value === null || value === '' ? undefined : Number(value);
        break;
      }
      case 'hasKiloAccount':
      case 'hasGitHubIntegration':
      case 'hasCodeReviewsEnabled':
      case 'isOnboardingComplete': {
        const value = searchParams.get(key);
        raw[key] = value === null || value === '' ? undefined : value;
        break;
      }
      case 'sortField':
        raw[key] = searchParams.get(key) || 'createdAt';
        break;
      case 'sortDirection':
        raw[key] = searchParams.get(key) || 'desc';
        break;
      default: {
        const exhaustiveCheck: never = key;
        throw new Error(`Unhandled filter key: ${String(exhaustiveCheck)}`);
      }
    }
  }
  const result = ossSponsorshipListFiltersSchema.safeParse(raw);
  if (!result.success) {
    const field = result.error.issues[0]?.path[0];
    const error =
      field === 'tier'
        ? 'Invalid tier'
        : field === 'sortField'
          ? 'Invalid sort field'
          : field === 'sortDirection'
            ? 'Invalid sort direction'
            : 'Invalid filter value';
    return { ok: false, error };
  }
  return { ok: true, filters: result.data };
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

export function extractOssRepoNameFromUrl(githubUrl: string): string | null {
  if (!isSafeOssGitHubUrl(githubUrl)) {
    return null;
  }
  try {
    const parsed = new URL(githubUrl);
    const pathParts = parsed.pathname.split('/').filter(Boolean);
    if (pathParts.length < 2) {
      return null;
    }
    const repoName = pathParts[1].replace(/\.git$/, '');
    return repoName || null;
  } catch {
    return null;
  }
}

export const MAX_OSS_CSV_ROWS = 1000;

export const ossCsvRowSchema = z.object({
  githubUrl: z.string().url().refine(isSafeOssGitHubUrl, {
    message: 'GitHub URL must be an https://github.com URL',
  }),
  email: z.string().email(),
  creditsDollars: z.number().nonnegative().max(MAX_OSS_MONTHLY_CREDITS_DOLLARS),
  tier: ossTierSchema,
});

export type OssCsvRow = z.infer<typeof ossCsvRowSchema>;

export const processOssCsvInputSchema = z.array(ossCsvRowSchema).max(MAX_OSS_CSV_ROWS);
