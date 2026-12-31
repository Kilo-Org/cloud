import { describe, expect, it } from '@jest/globals';
import {
  isOssSponsorshipTier,
  OSS_SPONSORSHIP_TIERS,
  type OssSponsorshipTier,
} from '@kilocode/app-shared/organizations';
import {
  MAX_OSS_CSV_ROWS,
  OSS_SPONSORSHIP_SORT_FIELDS,
  OSS_TIERS,
  OSS_TIER_CONFIG,
  extractOssRepoNameFromUrl,
  getOssTierName,
  isOssTier,
  normalizeOssCreditsForTier,
  ossTierAllowsCredits,
  parseOssSponsorshipListFilters,
  processOssCsvInputSchema,
  serializeOssSponsorshipListFilters,
  type OssTier,
} from './constants';

describe('OSS sponsorship tier registry', () => {
  it('defines the canonical tier names and credit eligibility', () => {
    expect(OSS_TIERS).toEqual([1, 2, 3]);
    expect(OSS_TIER_CONFIG).toEqual({
      1: { name: 'Premier', allowsCredits: true },
      2: { name: 'Growth', allowsCredits: true },
      3: { name: 'Seed', allowsCredits: false },
    });
    expect(OSS_TIERS.map(getOssTierName)).toEqual(['Premier', 'Growth', 'Seed']);
    expect(OSS_TIERS.map(ossTierAllowsCredits)).toEqual([true, true, false]);
  });

  it('re-exports the canonical entitlement tier contract by reference', () => {
    expect(OSS_TIERS).toBe(OSS_SPONSORSHIP_TIERS);
    expect(isOssTier).toBe(isOssSponsorshipTier);
    const tier: OssTier = 1;
    const canonicalTier: OssSponsorshipTier = tier;
    expect(canonicalTier).toBe(1);
  });

  it('extracts repository names only from HTTPS GitHub URLs', () => {
    expect(extractOssRepoNameFromUrl('https://github.com/owner/repo')).toBe('repo');
    expect(extractOssRepoNameFromUrl('https://github.com/owner/repo.git')).toBe('repo');
    expect(extractOssRepoNameFromUrl('http://github.com/owner/repo')).toBeNull();
    expect(extractOssRepoNameFromUrl('javascript:alert(1)')).toBeNull();
    expect(extractOssRepoNameFromUrl('https://evil.example/owner/repo')).toBeNull();
    expect(extractOssRepoNameFromUrl('https://github.com/owner')).toBeNull();
  });

  it('caps the CSV import contract at MAX_OSS_CSV_ROWS', () => {
    const row = {
      githubUrl: 'https://github.com/owner/repo',
      email: 'owner@example.com',
      creditsDollars: 100,
      tier: 1 as const,
    };
    expect(MAX_OSS_CSV_ROWS).toBe(1000);
    expect(processOssCsvInputSchema.safeParse(Array(MAX_OSS_CSV_ROWS).fill(row)).success).toBe(
      true
    );
    expect(processOssCsvInputSchema.safeParse(Array(MAX_OSS_CSV_ROWS + 1).fill(row)).success).toBe(
      false
    );
  });

  it('guards tier values and preserves the Unknown fallback', () => {
    expect(isOssTier(1)).toBe(true);
    expect(isOssTier(3)).toBe(true);
    expect(isOssTier(0)).toBe(false);
    expect(isOssTier(4)).toBe(false);
    expect(isOssTier(null)).toBe(false);
    expect(getOssTierName(null)).toBe('Unknown');
    expect(getOssTierName(99)).toBe('Unknown');
  });

  it('normalizes credits and the initial grant for Seed-tier organizations', () => {
    expect(normalizeOssCreditsForTier(1, 250)).toBe(250);
    expect(normalizeOssCreditsForTier(2, 250)).toBe(250);
    expect(normalizeOssCreditsForTier(3, 250)).toBe(0);
    expect(normalizeOssCreditsForTier(3, 0)).toBe(0);
    expect(normalizeOssCreditsForTier(1, -5)).toBe(0);
  });
});

describe('OSS sponsorship list filters', () => {
  it('defines the canonical sort fields', () => {
    expect(OSS_SPONSORSHIP_SORT_FIELDS).toContain('organizationName');
    expect(OSS_SPONSORSHIP_SORT_FIELDS).toContain('createdAt');
    expect(new Set(OSS_SPONSORSHIP_SORT_FIELDS).size).toBe(OSS_SPONSORSHIP_SORT_FIELDS.length);
  });

  it('serializes active filters in canonical order and omits empty values', () => {
    expect(serializeOssSponsorshipListFilters({}).toString()).toBe('');
    const params = serializeOssSponsorshipListFilters({
      search: 'acme',
      tier: 2,
      hasKiloAccount: 'yes',
      hasGitHubIntegration: 'no',
      hasCodeReviewsEnabled: 'yes',
      isOnboardingComplete: 'no',
      sortField: 'organizationName',
      sortDirection: 'asc',
    });
    expect(Array.from(params.entries())).toEqual([
      ['search', 'acme'],
      ['tier', '2'],
      ['hasKiloAccount', 'yes'],
      ['hasGitHubIntegration', 'no'],
      ['hasCodeReviewsEnabled', 'yes'],
      ['isOnboardingComplete', 'no'],
      ['sortField', 'organizationName'],
      ['sortDirection', 'asc'],
    ]);
    expect(
      serializeOssSponsorshipListFilters({
        search: '',
        tier: undefined,
        sortField: 'createdAt',
        sortDirection: 'desc',
      }).toString()
    ).toBe('sortField=createdAt&sortDirection=desc');
  });

  it('ignores unexpected extra keys on filter objects', () => {
    const extra = {
      search: 'acme',
      unexpected: 'ignored',
    } as Parameters<typeof serializeOssSponsorshipListFilters>[0];
    expect(serializeOssSponsorshipListFilters(extra).toString()).toBe('search=acme');
  });

  it('parses serialized filters and applies defaults', () => {
    expect(parseOssSponsorshipListFilters(new URLSearchParams())).toEqual({
      ok: true,
      filters: { sortField: 'createdAt', sortDirection: 'desc' },
    });
    const serialized = serializeOssSponsorshipListFilters({
      search: 'acme',
      tier: 2,
      hasKiloAccount: 'yes',
      hasGitHubIntegration: 'no',
      hasCodeReviewsEnabled: 'yes',
      isOnboardingComplete: 'no',
      sortField: 'organizationName',
      sortDirection: 'asc',
    });
    expect(parseOssSponsorshipListFilters(serialized)).toEqual({
      ok: true,
      filters: {
        search: 'acme',
        tier: 2,
        hasKiloAccount: 'yes',
        hasGitHubIntegration: 'no',
        hasCodeReviewsEnabled: 'yes',
        isOnboardingComplete: 'no',
        sortField: 'organizationName',
        sortDirection: 'asc',
      },
    });
  });

  it('treats empty values as absent and trims search', () => {
    const params = new URLSearchParams({
      search: '  acme  ',
      tier: '',
      hasKiloAccount: '',
      sortField: '',
      sortDirection: '',
      unexpected: 'ignored',
    });
    expect(parseOssSponsorshipListFilters(params)).toEqual({
      ok: true,
      filters: { search: 'acme', sortField: 'createdAt', sortDirection: 'desc' },
    });
    expect(parseOssSponsorshipListFilters(new URLSearchParams({ search: '   ' }))).toEqual({
      ok: true,
      filters: { sortField: 'createdAt', sortDirection: 'desc' },
    });
  });

  it('rejects invalid filter values', () => {
    const invalid: Record<string, string>[] = [
      { tier: '9' },
      { sortField: 'unknown' },
      { sortDirection: 'sideways' },
      { hasKiloAccount: 'maybe' },
      { hasGitHubIntegration: 'maybe' },
      { hasCodeReviewsEnabled: 'maybe' },
      { isOnboardingComplete: 'maybe' },
    ];
    for (const params of invalid) {
      const result = parseOssSponsorshipListFilters(new URLSearchParams(params));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
    }
  });
});
