import { describe, expect, it } from 'vitest';

import { type UsageTableRow } from '@/lib/hooks/use-usage-analytics';

import {
  buildUsageBreakdownHref,
  formatUsageTableDimensionValue,
  normalizeUsageTableSort,
  parseUsageBreakdownQuery,
  serializeUsageBreakdownQuery,
  sortUsageTableRows,
  type UsageTableSortKey,
} from './usage-table';
import { addUsageFilter, clearUsageFilters } from './usage-filters';

function row(overrides: Partial<UsageTableRow> & Pick<UsageTableRow, 'datetime'>): UsageTableRow {
  return {
    dimensions: {},
    costMicrodollars: 0,
    requestCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cacheHitTokens: 0,
    errorCount: 0,
    ...overrides,
  };
}

const NEWEST = row({
  datetime: '2026-12-18T00:00:00.000Z',
  dimensions: { model: 'beta-model' },
  costMicrodollars: 5_000_000,
  requestCount: 12,
  inputTokens: 2_000,
  outputTokens: 400,
});
const OLDEST = row({
  datetime: '2026-12-16T00:00:00.000Z',
  dimensions: { model: 'gamma-model' },
  costMicrodollars: 1_000_000,
  requestCount: 30,
  inputTokens: 500,
  outputTokens: 100,
});
const MIDDLE = row({
  datetime: '2026-12-17T00:00:00.000Z',
  dimensions: { model: 'alpha-model' },
  costMicrodollars: 9_000_000,
  requestCount: 5,
  inputTokens: 4_000,
  outputTokens: 800,
});
const ROWS = [NEWEST, OLDEST, MIDDLE] as const;
const ROW_KEYS = ROWS.map(item => item.datetime);

function dates(items: readonly UsageTableRow[]): string[] {
  return items.map(item => item.datetime);
}

describe('sortUsageTableRows', () => {
  const cases: readonly (readonly [UsageTableSortKey, string[], string[]])[] = [
    [
      'datetime',
      ['2026-12-18T00:00:00.000Z', '2026-12-17T00:00:00.000Z', '2026-12-16T00:00:00.000Z'],
      ['2026-12-16T00:00:00.000Z', '2026-12-17T00:00:00.000Z', '2026-12-18T00:00:00.000Z'],
    ],
    [
      'dimension',
      ['2026-12-16T00:00:00.000Z', '2026-12-18T00:00:00.000Z', '2026-12-17T00:00:00.000Z'],
      ['2026-12-17T00:00:00.000Z', '2026-12-18T00:00:00.000Z', '2026-12-16T00:00:00.000Z'],
    ],
    [
      'cost',
      ['2026-12-17T00:00:00.000Z', '2026-12-18T00:00:00.000Z', '2026-12-16T00:00:00.000Z'],
      ['2026-12-16T00:00:00.000Z', '2026-12-18T00:00:00.000Z', '2026-12-17T00:00:00.000Z'],
    ],
    [
      'requests',
      ['2026-12-16T00:00:00.000Z', '2026-12-18T00:00:00.000Z', '2026-12-17T00:00:00.000Z'],
      ['2026-12-17T00:00:00.000Z', '2026-12-18T00:00:00.000Z', '2026-12-16T00:00:00.000Z'],
    ],
    [
      'inputTokens',
      ['2026-12-17T00:00:00.000Z', '2026-12-18T00:00:00.000Z', '2026-12-16T00:00:00.000Z'],
      ['2026-12-16T00:00:00.000Z', '2026-12-18T00:00:00.000Z', '2026-12-17T00:00:00.000Z'],
    ],
    [
      'outputTokens',
      ['2026-12-17T00:00:00.000Z', '2026-12-18T00:00:00.000Z', '2026-12-16T00:00:00.000Z'],
      ['2026-12-16T00:00:00.000Z', '2026-12-18T00:00:00.000Z', '2026-12-17T00:00:00.000Z'],
    ],
  ];

  it.each(cases)('sorts %s descending and ascending', (key, descending, ascending) => {
    expect(dates(sortUsageTableRows(ROWS, { key, direction: 'desc' }, 'model'))).toEqual(
      descending
    );
    expect(dates(sortUsageTableRows(ROWS, { key, direction: 'asc' }, 'model'))).toEqual(ascending);
  });

  it('returns a fresh array and leaves the input order untouched', () => {
    const sorted = sortUsageTableRows(ROWS, { key: 'cost', direction: 'asc' }, 'none');
    expect(sorted).not.toBe(ROWS);
    expect(dates(ROWS)).toEqual(ROW_KEYS);
  });

  it('keeps ties deterministic across direction changes', () => {
    const tied = [
      row({ datetime: '2026-12-18T00:00:00.000Z', costMicrodollars: 2_000_000 }),
      row({
        datetime: '2026-12-18T00:00:00.000Z',
        dimensions: { feature: 'z' },
        costMicrodollars: 2_000_000,
      }),
      row({
        datetime: '2026-12-17T00:00:00.000Z',
        dimensions: { feature: 'a' },
        costMicrodollars: 2_000_000,
      }),
    ];
    const asc = sortUsageTableRows(tied, { key: 'cost', direction: 'asc' }, 'none');
    const desc = sortUsageTableRows(tied, { key: 'cost', direction: 'desc' }, 'none');
    expect(dates(asc)).toEqual([
      '2026-12-17T00:00:00.000Z',
      '2026-12-18T00:00:00.000Z',
      '2026-12-18T00:00:00.000Z',
    ]);
    expect(dates(desc)).toEqual(dates(asc));
  });

  it('sorts the dimension column by the displayed label, not the raw key', () => {
    const ada = row({
      datetime: '2026-12-18T00:00:00.000Z',
      dimensions: { user: 'user-b' },
    });
    const zoe = row({
      datetime: '2026-12-17T00:00:00.000Z',
      dimensions: { user: 'user-a' },
    });
    const sorted = sortUsageTableRows([zoe, ada], { key: 'dimension', direction: 'asc' }, 'user', {
      locale: 'en',
      userLabels: new Map([
        ['user-b', 'ada@example.com'],
        ['user-a', 'zoe@example.com'],
      ]),
    });
    expect(sorted.map(item => item.dimensions.user)).toEqual(['user-b', 'user-a']);
  });

  it('sorts dimension labels with the locale-aware collator', () => {
    const zebra = row({
      datetime: '2026-12-18T00:00:00.000Z',
      dimensions: { user: 'user-z' },
    });
    const inspect = row({
      datetime: '2026-12-17T00:00:00.000Z',
      dimensions: { user: 'user-i' },
    });
    const sorted = sortUsageTableRows(
      [zebra, inspect],
      { key: 'dimension', direction: 'asc' },
      'user',
      {
        locale: 'tr',
        userLabels: new Map([
          ['user-z', 'Zebra'],
          ['user-i', 'İnspect Usage'],
        ]),
      }
    );
    expect(sorted.map(item => item.dimensions.user)).toEqual(['user-i', 'user-z']);
  });

  it('resets a dimension sort when grouping switches to none', () => {
    const dimensionSort = { key: 'dimension' as const, direction: 'asc' as const };
    expect(normalizeUsageTableSort(dimensionSort, 'none')).toEqual({
      key: 'datetime',
      direction: 'desc',
    });
    expect(normalizeUsageTableSort(dimensionSort, 'model')).toBe(dimensionSort);
    const sorted = sortUsageTableRows(ROWS, dimensionSort, 'none');
    expect(dates(sorted)).toEqual([
      '2026-12-18T00:00:00.000Z',
      '2026-12-17T00:00:00.000Z',
      '2026-12-16T00:00:00.000Z',
    ]);
  });
});

describe('usage breakdown query params', () => {
  const params = {
    range: '7d' as const,
    dimension: 'model' as const,
    filters: addUsageFilter(
      addUsageFilter(clearUsageFilters(), 'model', 'include', 'acme/model'),
      'feature',
      'exclude',
      'code-review'
    ),
  };

  it('round-trips range, dimension and active filters', () => {
    const search = new URLSearchParams(serializeUsageBreakdownQuery(params));
    const parsed = parseUsageBreakdownQuery({
      range: search.get('range') ?? undefined,
      dimension: search.get('dimension') ?? undefined,
      filters: search.get('filters') ?? undefined,
    });
    expect(parsed).toEqual(params);
  });

  it('accepts a still-encoded filters value and falls back on malformed input', () => {
    const encoded = encodeURIComponent(JSON.stringify({ models: ['acme/model'] }));
    const parsed = parseUsageBreakdownQuery({ filters: encoded });
    expect(parsed.filters.models).toEqual(['acme/model']);
    expect(parsed.range).toBe('30d');
    expect(parsed.dimension).toBe('none');

    const fallback = parseUsageBreakdownQuery({
      range: 'bogus',
      dimension: 'bogus',
      filters: '{not-json',
    });
    expect(fallback.range).toBe('30d');
    expect(fallback.dimension).toBe('none');
    expect(fallback.filters).toEqual(clearUsageFilters());
  });

  it('builds personal and organization hrefs carrying the organization scope', () => {
    expect(buildUsageBreakdownHref({ kind: 'personal' }, params)).toContain(
      '/(app)/usage-breakdown?range=7d&dimension=model'
    );
    const orgHref = buildUsageBreakdownHref(
      { kind: 'organization', organizationId: 'org 1', orgWide: true },
      params
    );
    expect(orgHref).toContain('/(app)/(tabs)/(3_profile)/organization/usage-breakdown?');
    expect(orgHref).toContain('&org=org%201');
  });
});

describe('formatUsageTableDimensionValue', () => {
  it('humanizes feature and mode keys, resolves user labels and leaves ids intact', () => {
    expect(formatUsageTableDimensionValue('feature', 'code-review', { locale: 'en' })).toBe(
      'Code Review'
    );
    expect(formatUsageTableDimensionValue('mode', 'smoke_mode', { locale: 'en' })).toBe(
      'Smoke Mode'
    );
    expect(
      formatUsageTableDimensionValue('user', 'user-1', {
        locale: 'en',
        userLabels: new Map([['user-1', 'ada@example.com']]),
      })
    ).toBe('ada@example.com');
    expect(
      formatUsageTableDimensionValue('user', 'user-2', { locale: 'en', userLabels: new Map() })
    ).toBe('user-2');
    expect(
      formatUsageTableDimensionValue('model', 'anthropic/claude-sonnet-4', { locale: 'en' })
    ).toBe('anthropic/claude-sonnet-4');
    expect(formatUsageTableDimensionValue('project', '', { locale: 'en' })).toBe('');
  });
});
