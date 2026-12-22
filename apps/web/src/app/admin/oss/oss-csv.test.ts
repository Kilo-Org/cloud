import { describe, expect, it } from '@jest/globals';
import { generateSkippedRowsCsv, generateSponsorshipsCsv } from './oss-csv';

describe('generateSkippedRowsCsv', () => {
  it('neutralizes formula-leading raw lines and reasons', () => {
    const csv = generateSkippedRowsCsv([
      { lineNumber: 2, rawLine: '=HYPERLINK("https://evil.test","click")', reason: '+reason' },
      { lineNumber: 3, rawLine: '\t-1+1', reason: '@SUM(A1:A2)' },
      { lineNumber: 4, rawLine: ' =cmd', reason: 'plain, "quoted"\nreason' },
    ]);

    expect(csv.split('\n')[0]).toBe('Line Number,Raw Line,Reason');
    expect(csv.split('\n').slice(1, 2)).toEqual([
      '2,"\'=HYPERLINK(""https://evil.test"",""click"")",\'+reason',
    ]);
    expect(csv).toContain(`3,'\t-1+1,'@SUM(A1:A2)`);
    expect(csv).toContain('4,\' =cmd,"plain, ""quoted""\nreason"');
  });

  it('leaves ordinary rows readable', () => {
    expect(generateSkippedRowsCsv([{ lineNumber: 2, rawLine: 'a,b', reason: 'bad tier' }])).toBe(
      'Line Number,Raw Line,Reason\n2,"a,b",bad tier'
    );
  });
});

describe('generateSponsorshipsCsv', () => {
  const base = {
    organizationName: 'acme',
    organizationId: 'org_1',
    email: 'owner@example.com',
    kiloUserId: 'user_1',
    hasKiloAccount: true,
    hasGitHubIntegration: false,
    hasCodeReviewsEnabled: true,
    isOnboardingComplete: false,
    hasCompletedCodeReview: true,
    hasKiloClawInstance: false,
    lastCodeReviewDate: '2026-01-02T03:04:05.000Z',
    tier: 1,
    monthlyCreditsUsd: 100,
    currentBalanceUsd: 25,
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  it('neutralizes formula-leading cells and quotes special characters', () => {
    const csv = generateSponsorshipsCsv([
      {
        ...base,
        organizationName: '=SUM(A1:A2)',
        organizationId: '+org',
        email: '-owner@example.com',
        kiloUserId: '@user',
        lastCodeReviewDate: null,
      },
      {
        ...base,
        organizationName: ' =cmd, "quoted"',
        organizationId: '\t\r=1',
        tier: 2,
      },
    ]);

    const [header, first, second] = csv.split('\n');
    expect(header).toBe(
      'Organization Name,Organization ID,Owner Email,Kilo User ID,Has Kilo Account,GitHub Integration,Code Reviews Enabled,Onboarding Complete,Has Completed Code Review,Has KiloClaw Instance,Last Code Review Date,Tier,Monthly Credits (USD),Current Balance (USD),Created At'
    );
    expect(first).toBe(
      "'=SUM(A1:A2),'+org,'-owner@example.com,'@user,Yes,No,Yes,No,Yes,No,,Premier,100.00,25.00,2026-01-01T00:00:00.000Z"
    );
    expect(second).toContain(`"' =cmd, ""quoted""","'\t\r=1"`);
    expect(second).toContain(',Growth,');
  });

  it('keeps ordinary values unchanged', () => {
    const csv = generateSponsorshipsCsv([base]);
    expect(csv.split('\n')[1]).toBe(
      'acme,org_1,owner@example.com,user_1,Yes,No,Yes,No,Yes,No,2026-01-02T03:04:05.000Z,Premier,100.00,25.00,2026-01-01T00:00:00.000Z'
    );
  });
});
