import { csvField } from '@/lib/admin-csv';
import { getOssSponsorshipTierName } from '@kilocode/web-shared/lib/organizations/oss-sponsorship';
import type { SkippedRow } from './csv';

type SponsorshipExportRow = {
  organizationName: string;
  organizationId: string;
  email: string | null;
  kiloUserId: string | null;
  hasKiloAccount: boolean;
  hasGitHubIntegration: boolean;
  hasCodeReviewsEnabled: boolean;
  isOnboardingComplete: boolean;
  hasCompletedCodeReview: boolean;
  hasKiloClawInstance: boolean;
  lastCodeReviewDate: string | null;
  tier: number | null;
  monthlyCreditsUsd: number | null;
  currentBalanceUsd: number | null;
  createdAt: string;
};

const SPONSORSHIP_HEADERS = [
  'Organization Name',
  'Organization ID',
  'Owner Email',
  'Kilo User ID',
  'Has Kilo Account',
  'GitHub Integration',
  'Code Reviews Enabled',
  'Onboarding Complete',
  'Has Completed Code Review',
  'Has KiloClaw Instance',
  'Last Code Review Date',
  'Tier',
  'Monthly Credits (USD)',
  'Current Balance (USD)',
  'Created At',
];

export function getTierName(tier: number | null): string {
  return getOssSponsorshipTierName(tier) ?? 'Unknown';
}

function yesNo(value: boolean): string {
  return value ? 'Yes' : 'No';
}

export function skippedRowsCsv(skippedRows: readonly SkippedRow[]): string {
  return [
    'Line Number,Raw Line,Reason',
    ...skippedRows.map(row => `${row.lineNumber},${csvField(row.rawLine)},${csvField(row.reason)}`),
  ].join('\n');
}

export function sponsorshipsCsv(sponsorships: readonly SponsorshipExportRow[]): string {
  const rows = sponsorships.map(s =>
    [
      ...[
        s.organizationName,
        s.organizationId,
        s.email ?? '',
        s.kiloUserId ?? '',
        yesNo(s.hasKiloAccount),
        yesNo(s.hasGitHubIntegration),
        yesNo(s.hasCodeReviewsEnabled),
        yesNo(s.isOnboardingComplete),
        yesNo(s.hasCompletedCodeReview),
        yesNo(s.hasKiloClawInstance),
        s.lastCodeReviewDate ? new Date(s.lastCodeReviewDate).toISOString() : '',
        getTierName(s.tier),
      ].map(csvField),
      // Numbers stay numeric: a leading minus sign is a negative balance, not a formula.
      s.monthlyCreditsUsd?.toFixed(2) ?? '0',
      s.currentBalanceUsd?.toFixed(2) ?? '0',
      new Date(s.createdAt).toISOString(),
    ].join(',')
  );
  return [SPONSORSHIP_HEADERS.join(','), ...rows].join('\n');
}
