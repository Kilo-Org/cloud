import { csvField } from '@/lib/admin-csv';
import { getOssTierName } from '@/lib/oss-sponsorship/constants';
import type { SkippedRow } from './csv';

export type SponsorshipExportRow = {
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
  return getOssTierName(tier);
}

function yesNo(value: boolean): string {
  return value ? 'Yes' : 'No';
}

export function sponsorshipCsvHeader(): string {
  return SPONSORSHIP_HEADERS.join(',');
}

export function sponsorshipCsvRow(s: SponsorshipExportRow): string {
  return [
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
  ].join(',');
}

export function skippedRowsCsv(skippedRows: readonly SkippedRow[]): string {
  return [
    'Line Number,Raw Line,Reason',
    ...skippedRows.map(row => `${row.lineNumber},${csvField(row.rawLine)},${csvField(row.reason)}`),
  ].join('\n');
}

export function sponsorshipsCsv(sponsorships: readonly SponsorshipExportRow[]): string {
  return [sponsorshipCsvHeader(), ...sponsorships.map(sponsorshipCsvRow)].join('\n');
}
