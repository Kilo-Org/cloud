import { describe, expect, it } from '@jest/globals';
import { parseCsvRecords } from '@/lib/admin-csv';
import { getTierName, skippedRowsCsv, sponsorshipsCsv } from './export-csv';
import {
  OSS_SPONSORSHIP_TIER_CONFIG,
  OSS_SPONSORSHIP_TIERS,
} from '@kilocode/web-shared/lib/organizations/oss-sponsorship';

describe('OSS sponsorship CSV exports', () => {
  it('reads tier names from the canonical sponsorship tier config', () => {
    for (const tier of OSS_SPONSORSHIP_TIERS) {
      expect(getTierName(tier)).toBe(OSS_SPONSORSHIP_TIER_CONFIG[tier].name);
    }
    expect(getTierName(null)).toBe('Unknown');
    expect(getTierName(4)).toBe('Unknown');
  });

  it('writes formula-leading text cells as literal text and keeps numbers numeric', () => {
    const csv = sponsorshipsCsv([
      {
        organizationName: '=HYPERLINK("https://evil.example","x"), Inc',
        organizationId: '00000000-0000-4000-8000-000000000001',
        email: '+cmd,x@example.com',
        kiloUserId: '@user',
        hasKiloAccount: true,
        hasGitHubIntegration: false,
        hasCodeReviewsEnabled: false,
        isOnboardingComplete: false,
        hasCompletedCodeReview: false,
        hasKiloClawInstance: false,
        lastCodeReviewDate: null,
        tier: 1,
        monthlyCreditsUsd: 10,
        currentBalanceUsd: -5,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);

    const [header, row] = parseCsvRecords(csv);
    expect(row.fields).toHaveLength(header.fields.length);
    expect(row.fields.slice(0, 4)).toEqual([
      '\'=HYPERLINK("https://evil.example","x"), Inc',
      '00000000-0000-4000-8000-000000000001',
      "'+cmd,x@example.com",
      "'@user",
    ]);
    expect(row.fields.slice(12, 14)).toEqual(['10.00', '-5.00']);
  });

  it('writes formula-leading uploaded lines as literal text', () => {
    const csv = skippedRowsCsv([{ lineNumber: 2, rawLine: '=1+1,"a"', reason: '-bad, row' }]);

    expect(parseCsvRecords(csv)[1].fields).toEqual(['2', '\'=1+1,"a"', "'-bad, row"]);
  });
});
