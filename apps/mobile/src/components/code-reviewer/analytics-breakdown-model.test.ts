import { describe, expect, it } from 'vitest';

import {
  type AnalyticsBreakdownData,
  barRectX,
  barWidthUnits,
  buildChangeTypeItems,
  buildComplexityItems,
  buildImpactItems,
  formatReviewModelName,
  stackedSegmentLayout,
} from './analytics-breakdown-model';

type ImpactBreakdown = AnalyticsBreakdownData['impactBreakdown'];

function makeImpact(overrides: Partial<ImpactBreakdown> = {}): ImpactBreakdown {
  return {
    impact: { low: 0, medium: 0, high: 0, unclassified: 0 },
    complexity: [],
    changeTypes: [],
    ...overrides,
  };
}

describe('analytics breakdown ordering', () => {
  it('keeps impact rows in low, medium, high, unclassified order with zero counts', () => {
    const items = buildImpactItems(
      makeImpact({ impact: { low: 2, medium: 0, high: 5, unclassified: 1 } })
    );

    expect(items.map(item => item.key)).toEqual(['low', 'medium', 'high', 'unclassified']);
    expect(items.map(item => item.count)).toEqual([2, 0, 5, 1]);
    expect(items.map(item => item.colorToken)).toEqual([
      'info',
      'warn',
      'destructive',
      'mutedForeground',
    ]);
  });

  it('keeps complexity rows in low, medium, high order and fills missing levels with zero', () => {
    const items = buildComplexityItems(
      makeImpact({
        complexity: [
          { value: 'medium', count: 3, lowConfidenceCount: 1 },
          { value: 'low', count: 4, lowConfidenceCount: 0 },
        ],
      })
    );

    expect(items.map(item => item.key)).toEqual(['low', 'medium', 'high']);
    expect(items.map(item => item.count)).toEqual([4, 3, 0]);
    expect(items.map(item => item.lowConfidenceCount)).toEqual([0, 1, 0]);
  });

  it('sorts change types by count descending and then value ascending', () => {
    const items = buildChangeTypeItems(
      makeImpact({
        changeTypes: [
          { value: 'refactor', count: 2, lowConfidenceCount: 0 },
          { value: 'feature', count: 5, lowConfidenceCount: 1 },
          { value: 'bug_fix', count: 2, lowConfidenceCount: 0 },
        ],
      })
    );

    expect(items.map(item => item.key)).toEqual(['feature', 'bug_fix', 'refactor']);
    expect(items.map(item => item.lowConfidenceCount)).toEqual([1, 0, 0]);
  });
});

describe('analytics breakdown model names', () => {
  it('strips the provider prefix before the first slash', () => {
    expect(formatReviewModelName('anthropic/claude-sonnet-4')).toBe('claude-sonnet-4');
    expect(formatReviewModelName(' openai/gpt-5 ')).toBe('gpt-5');
    expect(formatReviewModelName('openrouter/meta/llama-4')).toBe('meta/llama-4');
  });

  it('keeps a model id without a provider prefix and falls back on empty metadata', () => {
    expect(formatReviewModelName('gpt-5')).toBe('gpt-5');
    expect(formatReviewModelName(null)).toBeNull();
    expect(formatReviewModelName('   ')).toBeNull();
    expect(formatReviewModelName('/')).toBe('/');
  });
});

describe('analytics breakdown bar geometry', () => {
  it('scales counts against the largest count and clamps to the track', () => {
    expect(barWidthUnits(0, 10)).toBe(0);
    expect(barWidthUnits(5, 10)).toBe(50);
    expect(barWidthUnits(20, 10)).toBe(100);
    expect(barWidthUnits(3, 0)).toBe(0);
  });

  it('mirrors the rectangle x coordinate in right-to-left layouts', () => {
    expect(barRectX(40, false)).toBe(0);
    expect(barRectX(40, true)).toBe(60);
    expect(barRectX(0, true)).toBe(100);
  });

  it('lays out only non-zero severity segments and mirrors them for right-to-left', () => {
    const segments = [
      { key: 'critical', count: 2 },
      { key: 'warning', count: 0 },
      { key: 'suggestion', count: 2 },
    ] as const;

    expect(stackedSegmentLayout(segments, 8, false)).toEqual([
      { key: 'critical', x: 0, width: 25 },
      { key: 'suggestion', x: 25, width: 25 },
    ]);
    expect(stackedSegmentLayout(segments, 8, true)).toEqual([
      { key: 'critical', x: 75, width: 25 },
      { key: 'suggestion', x: 50, width: 25 },
    ]);
  });
});
