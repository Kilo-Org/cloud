import { csvField } from '@/lib/admin-csv';

export type SkippedRow = {
  lineNumber: number;
  rawLine: string;
  reason: string;
};

export type OssSponsorshipCsvRow = {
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
  lastCodeReviewDate: Date | string | null;
  tier: number | null;
  monthlyCreditsUsd: number | null;
  currentBalanceUsd: number | null;
  createdAt: Date | string;
};

function getTierName(tier: number | null): string {
  if (tier === 1) return 'Premier';
  if (tier === 2) return 'Growth';
  if (tier === 3) return 'Seed';
  return 'Unknown';
}

function formatDate(value: Date | string | null): string {
  return value ? new Date(value).toISOString() : '';
}

export function generateSkippedRowsCsv(skippedRows: SkippedRow[]): string {
  const header = ['Line Number', 'Raw Line', 'Reason'].map(csvField).join(',');
  const rows = skippedRows.map(row =>
    [String(row.lineNumber), row.rawLine, row.reason].map(csvField).join(',')
  );
  return [header, ...rows].join('\n');
}

export function generateSponsorshipsCsv(sponsorships: OssSponsorshipCsvRow[]): string {
  const headers = [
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

  const rows = sponsorships.map(s => [
    s.organizationName,
    s.organizationId,
    s.email || '',
    s.kiloUserId || '',
    s.hasKiloAccount ? 'Yes' : 'No',
    s.hasGitHubIntegration ? 'Yes' : 'No',
    s.hasCodeReviewsEnabled ? 'Yes' : 'No',
    s.isOnboardingComplete ? 'Yes' : 'No',
    s.hasCompletedCodeReview ? 'Yes' : 'No',
    s.hasKiloClawInstance ? 'Yes' : 'No',
    formatDate(s.lastCodeReviewDate),
    getTierName(s.tier),
    s.monthlyCreditsUsd?.toFixed(2) || '0',
    s.currentBalanceUsd?.toFixed(2) || '0',
    formatDate(s.createdAt),
  ]);

  return [headers.map(csvField).join(','), ...rows.map(row => row.map(csvField).join(','))].join(
    '\n'
  );
}
