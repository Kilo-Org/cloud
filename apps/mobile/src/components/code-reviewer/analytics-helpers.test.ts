import { describe, expect, it } from 'vitest';

import {
  barWidthPercent,
  type CodeReviewAnalyticsContributorRow,
  type CodeReviewAnalyticsRepositoryRow,
  formatReviewModelName,
  nextSortDirection,
  resolveRepositorySelection,
  severitySegmentPercents,
  sortContributorRows,
  sortRepositoryRows,
} from './analytics-helpers';

const repository = (
  overrides: Partial<CodeReviewAnalyticsRepositoryRow>
): CodeReviewAnalyticsRepositoryRow => ({
  repository: 'acme/api',
  trackedPrsOrMrs: 1,
  estimatedImpactPoints: 1,
  highImpactChanges: 0,
  criticalFindings: 0,
  warningFindings: 0,
  suggestionFindings: 0,
  ...overrides,
});

const contributor = (
  overrides: Partial<CodeReviewAnalyticsContributorRow>
): CodeReviewAnalyticsContributorRow => ({
  contributorKey: 'one',
  displayName: 'Ada',
  limitedIdentity: false,
  limitedData: false,
  trackedPrs: 1,
  estimatedImpactPoints: 1,
  highImpactPrs: 0,
  criticalFindings: 0,
  warningFindings: 0,
  suggestionFindings: 0,
  prsWithoutCriticalFindings: 1,
  ...overrides,
});

describe('analytics bar geometry', () => {
  it('clamps non-positive, non-finite and over-maximum figures', () => {
    expect(barWidthPercent(0, 10)).toBe(0);
    expect(barWidthPercent(-3, 10)).toBe(0);
    expect(barWidthPercent(5, 0)).toBe(0);
    expect(barWidthPercent(Number.NaN, 10)).toBe(0);
    expect(barWidthPercent(4, 2)).toBe(100);
    expect(barWidthPercent(5, 10)).toBe(50);
  });

  it('computes zero-safe stacked severity segment widths', () => {
    expect(severitySegmentPercents({ critical: 2, warning: 1, suggestion: -1 }, 4)).toEqual({
      critical: 50,
      warning: 25,
      suggestion: 0,
    });
  });
});

describe('analytics labels', () => {
  it('strips the provider prefix and falls back when metadata is missing', () => {
    expect(formatReviewModelName('anthropic/claude-sonnet-4', 'Unavailable')).toBe(
      'claude-sonnet-4'
    );
    expect(formatReviewModelName('openai/gpt-5/mini', 'Unavailable')).toBe('gpt-5/mini');
    expect(formatReviewModelName('local-model', 'Unavailable')).toBe('local-model');
    expect(formatReviewModelName(null, 'Unavailable')).toBe('Unavailable');
    expect(formatReviewModelName('   ', 'Unavailable')).toBe('Unavailable');
  });
});

describe('repository selection', () => {
  it('keeps a stored selection through placeholder data', () => {
    expect(resolveRepositorySelection('acme/api', [], true)).toBe('acme/api');
  });

  it('clears a selection the settled response no longer offers', () => {
    expect(resolveRepositorySelection('gone/repo', ['acme/api'], false)).toBeUndefined();
    expect(resolveRepositorySelection('acme/api', ['acme/api'], false)).toBe('acme/api');
    expect(resolveRepositorySelection(undefined, ['acme/api'], false)).toBeUndefined();
  });
});

describe('analytics sorting', () => {
  it('toggles direction only when re-selecting the active key', () => {
    expect(
      nextSortDirection(
        { key: 'estimatedImpactPoints', direction: 'descending' },
        'repository',
        'ascending'
      )
    ).toBe('ascending');
    expect(
      nextSortDirection(
        { key: 'estimatedImpactPoints', direction: 'descending' },
        'estimatedImpactPoints',
        'ascending'
      )
    ).toBe('ascending');
    expect(
      nextSortDirection(
        { key: 'estimatedImpactPoints', direction: 'ascending' },
        'estimatedImpactPoints',
        'ascending'
      )
    ).toBe('descending');
  });

  it('sorts repository rows by numbers and text with a deterministic tie break', () => {
    const rows = [
      repository({ repository: 'b/repo', estimatedImpactPoints: 4 }),
      repository({ repository: 'a/repo', estimatedImpactPoints: 4 }),
      repository({ repository: 'c/repo', estimatedImpactPoints: 9 }),
    ];
    expect(
      sortRepositoryRows(rows, 'estimatedImpactPoints', 'descending').map(row => row.repository)
    ).toEqual(['c/repo', 'a/repo', 'b/repo']);
    expect(sortRepositoryRows(rows, 'repository', 'ascending').map(row => row.repository)).toEqual([
      'a/repo',
      'b/repo',
      'c/repo',
    ]);
  });

  it('keeps limited-data contributors after full-data contributors in every sort', () => {
    const full = contributor({
      contributorKey: 'full',
      displayName: 'Zoe',
      estimatedImpactPoints: 1,
    });
    const limited = contributor({
      contributorKey: 'limited',
      displayName: 'Ada',
      limitedData: true,
      estimatedImpactPoints: 999,
    });

    for (const key of ['displayName', 'estimatedImpactPoints'] as const) {
      for (const direction of ['ascending', 'descending'] as const) {
        expect(
          sortContributorRows([limited, full], key, direction).map(row => row.contributorKey)
        ).toEqual(['full', 'limited']);
      }
    }
  });
});
