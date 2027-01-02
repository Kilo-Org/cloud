/* eslint-disable max-lines -- sorting, query parsing and breakdown href contracts share one suite */
import { describe, expect, it, vi } from 'vitest';

import { type UsageTableRow } from '@/lib/hooks/use-usage-analytics';
import { USAGE_RANGE_OPTIONS } from '@/lib/hooks/usage-window';

import {
  buildUsageBreakdownHref,
  formatUsageTableDimensionValue,
  normalizeUsageTableSort,
  parseUsageBreakdownQuery,
  serializeUsageBreakdownQuery,
  sortUsageTableRows,
  type UsageTableSortKey,
} from './usage-table';
import type * as UsageFormatModule from './usage-format';
import { clearUsageFilters } from './usage-filters';

const humanizeCalls = vi.hoisted(() => [] as { value: string; locale: string }[]);

vi.mock('./usage-format', async importOriginal => {
  const actual = (await importOriginal()) as typeof UsageFormatModule;
  return {
    ...actual,
    humanizeDimension: (value: string, locale: string) => {
      humanizeCalls.push({ value, locale });
      return actual.humanizeDimension(value, locale);
    },
  };
});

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

function parseSerialized(query: string) {
  return parseUsageBreakdownQuery(Object.fromEntries(new URLSearchParams(query)));
}

const parseFilters = (filters: string) => parseUsageBreakdownQuery({ filters }).filters;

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

  it('reuses each tied row tie-break signature and skips it without a tie', () => {
    const tiedCounts: number[] = [];
    const tied = Array.from({ length: 32 }, (_, index) => {
      const dimensions = new Proxy(
        { b: `value-${index}`, a: `value-${index}` },
        {
          ownKeys(target) {
            tiedCounts[index] = (tiedCounts[index] ?? 0) + 1;
            return Reflect.ownKeys(target);
          },
        }
      );
      return row({
        datetime: '2026-12-18T00:00:00.000Z',
        dimensions: dimensions as UsageTableRow['dimensions'],
        outputTokens: 10,
      });
    });
    sortUsageTableRows(tied, { key: 'outputTokens', direction: 'asc' }, 'none');
    expect(tiedCounts.some(count => count > 0)).toBe(true);
    expect(tiedCounts.every(count => count <= 1)).toBe(true);

    const untiedCounts: number[] = [];
    const untied = [1, 2].map((outputTokens, index) => {
      const dimensions = new Proxy(
        { b: `value-${index}`, a: `value-${index}` },
        {
          ownKeys(target) {
            untiedCounts[index] = (untiedCounts[index] ?? 0) + 1;
            return Reflect.ownKeys(target);
          },
        }
      );
      return row({
        datetime: '2026-12-18T00:00:00.000Z',
        dimensions: dimensions as UsageTableRow['dimensions'],
        outputTokens,
      });
    });
    sortUsageTableRows(untied, { key: 'outputTokens', direction: 'asc' }, 'none');
    expect(untiedCounts).toEqual([]);
  });

  it('formats each distinct transforming dimension value once per call', () => {
    humanizeCalls.length = 0;
    const rows = Array.from({ length: 24 }, (_, index) =>
      row({
        datetime: '2026-12-18T00:00:00.000Z',
        dimensions: { feature: `feature-${index % 3}` },
        outputTokens: index + 1,
      })
    );
    const enSorted = sortUsageTableRows(rows, { key: 'dimension', direction: 'asc' }, 'feature', {
      locale: 'en',
    });
    expect(enSorted).toHaveLength(24);
    expect(humanizeCalls).toEqual([
      { value: 'feature-0', locale: 'en' },
      { value: 'feature-1', locale: 'en' },
      { value: 'feature-2', locale: 'en' },
    ]);

    humanizeCalls.length = 0;
    sortUsageTableRows(rows, { key: 'dimension', direction: 'asc' }, 'feature', { locale: 'tr' });
    expect(humanizeCalls).toEqual([
      { value: 'feature-0', locale: 'tr' },
      { value: 'feature-1', locale: 'tr' },
      { value: 'feature-2', locale: 'tr' },
    ]);
  });

  it('orders tie-break signatures for empty, single, undefined and multi-key dimensions', () => {
    const base = { datetime: '2026-12-18T00:00:00.000Z', outputTokens: 5 };
    const empty = row({ ...base, dimensions: {} });
    const multi = row({ ...base, dimensions: { b: '2', a: '1' } });
    const multiReordered = row({ ...base, dimensions: { a: '1', b: '2' } });
    const single = row({ ...base, dimensions: { feature: 'a' } });
    const singleUndefined = row({
      ...base,
      dimensions: { feature: undefined } as unknown as UsageTableRow['dimensions'],
    });
    const sorted = sortUsageTableRows(
      [single, multi, empty, singleUndefined, multiReordered],
      { key: 'cost', direction: 'asc' },
      'none'
    );
    expect(sorted).toEqual([empty, multi, multiReordered, singleUndefined, single]);
  });

  it('returns a fresh array for empty and single-row inputs', () => {
    const empty: UsageTableRow[] = [];
    const emptyResult = sortUsageTableRows(empty, { key: 'cost', direction: 'asc' }, 'none');
    expect(emptyResult).not.toBe(empty);
    expect(emptyResult).toEqual([]);

    const single = row({ datetime: '2026-12-18T00:00:00.000Z' });
    const input = [single];
    const result = sortUsageTableRows(input, { key: 'cost', direction: 'asc' }, 'none');
    expect(result).not.toBe(input);
    expect(result).toEqual([single]);
    expect(result[0]).toBe(single);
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
    filters: { ...clearUsageFilters(), models: ['acme/model'], excludedFeatures: ['code-review'] },
  };
  const defaults = { range: '30d', dimension: 'none', filters: clearUsageFilters() };
  const overrides = { inferenceProviders: ['bedrock'], excludedInferenceProviders: ['openai'] };
  const providerFilters = { ...clearUsageFilters(), ...overrides };
  const dimension = 'inferenceProvider' as const;
  const providerParams = { range: '90d' as const, dimension, filters: providerFilters };

  it('round-trips range, dimension and active filters', () => {
    for (const current of [params, providerParams]) {
      expect(parseSerialized(serializeUsageBreakdownQuery(current))).toEqual(current);
    }
    for (const option of USAGE_RANGE_OPTIONS) {
      expect(parseSerialized(`range=${option.value}`).range).toBe(option.value);
    }
    const href = buildUsageBreakdownHref({ kind: 'personal' }, providerParams);
    expect(href).toContain('dimension=inferenceProvider');
  });

  it('accepts a still-encoded filters value and falls back on malformed input', () => {
    const encoded = encodeURIComponent(JSON.stringify({ models: ['acme/model'] }));
    const parsed = parseUsageBreakdownQuery({ filters: encoded });
    expect(parsed.filters.models).toEqual(['acme/model']);
    expect(parsed).toMatchObject({ range: '30d', dimension: 'none' });
    const providerJson = JSON.stringify(providerParams.filters);
    for (const filters of [providerJson, encodeURIComponent(providerJson)]) {
      expect(parseFilters(filters)).toEqual(providerParams.filters);
    }
    const fallback = parseUsageBreakdownQuery({
      range: 'bogus',
      dimension: 'bogus',
      filters: '{not-json',
    });
    expect(fallback).toEqual(defaults);
  });

  it('opens a saved provider grouping by inference provider with provider filters', () => {
    const filters = encodeURIComponent(JSON.stringify(providerParams.filters));
    const parsed = parseUsageBreakdownQuery({ range: '90d', dimension: 'provider', filters });
    expect(parsed).toEqual({ ...providerParams, dimension: 'inferenceProvider' });
  });

  it('restores legacy gateway provider filters without remapping them to inference', () => {
    const legacyJson = JSON.stringify({
      providers: ['vercel'],
      excludedProviders: ['baseten'],
      models: ['acme/model'],
    });
    const legacyParams = {
      range: '90d',
      dimension: 'provider',
      filters: encodeURIComponent(legacyJson),
      scope: 'org-1',
    };
    for (const filters of [legacyJson, encodeURIComponent(legacyJson)]) {
      expect(parseUsageBreakdownQuery({ ...legacyParams, filters })).toEqual({
        range: '90d',
        dimension: 'inferenceProvider',
        filters: {
          ...clearUsageFilters(),
          providers: ['vercel'],
          excludedProviders: ['baseten'],
          models: ['acme/model'],
        },
        scope: 'org-1',
      });
    }
    const parsed = parseUsageBreakdownQuery(legacyParams);
    const serialized = serializeUsageBreakdownQuery(parsed);
    expect(serialized).toContain('dimension=inferenceProvider');
    const serializedFilters = JSON.parse(
      new URLSearchParams(serialized).get('filters') ?? '{}'
    ) as Record<string, unknown>;
    expect(Object.keys(serializedFilters).sort()).toEqual([
      'excludedProviders',
      'models',
      'providers',
    ]);
    expect(parseSerialized(serialized)).toEqual(parsed);
  });

  it('keeps legacy gateway provider filters separate from inference provider filters', () => {
    const mixed = parseFilters(
      JSON.stringify({
        inferenceProviders: ['anthropic'],
        excludedProviders: ['openai'],
        providers: ['bedrock'],
        excludedInferenceProviders: ['google'],
      })
    );
    expect(mixed).toEqual({
      ...clearUsageFilters(),
      inferenceProviders: ['anthropic'],
      excludedInferenceProviders: ['google'],
      providers: ['bedrock'],
      excludedProviders: ['openai'],
    });
    const emptyCanonical = parseFilters(
      JSON.stringify({
        inferenceProviders: [],
        providers: ['bedrock'],
        excludedProviders: ['openai'],
      })
    );
    expect(emptyCanonical).toEqual({
      ...clearUsageFilters(),
      inferenceProviders: [],
      providers: ['bedrock'],
      excludedProviders: ['openai'],
    });
  });

  it('rejects schema-invalid legacy provider filters and preserves literal percent values', () => {
    const invalidLegacy = ['{"providers":"bedrock"}', '{"excludedProviders":[123]}'];
    for (const payload of invalidLegacy.flatMap(p => [p, encodeURIComponent(p)])) {
      expect(parseFilters(payload)).toEqual(clearUsageFilters());
    }
    const percentLegacy = JSON.stringify({
      providers: ['100%'],
      excludedProviders: ['50%20off'],
    });
    expect(parseFilters(percentLegacy)).toEqual({
      ...clearUsageFilters(),
      providers: ['100%'],
      excludedProviders: ['50%20off'],
    });
    expect(parseFilters(encodeURIComponent(percentLegacy))).toEqual({
      ...clearUsageFilters(),
      providers: ['100%'],
      excludedProviders: ['50%20off'],
    });
  });

  it('replays HEAD-serialized routes through an N-1-compatible reader', () => {
    const nMinusOneReader = (query: string) => {
      const search = Object.fromEntries(new URLSearchParams(query));
      const rawFilters = JSON.parse(search.filters ?? '{}') as Record<string, unknown>;
      const read = (canonical: string, legacy: string) => {
        const value = rawFilters[canonical] ?? rawFilters[legacy];
        return Array.isArray(value) ? value : [];
      };
      return {
        range: search.range,
        dimension: search.dimension === 'provider' ? 'inferenceProvider' : search.dimension,
        filters: {
          inferenceProviders: read('inferenceProviders', 'providers'),
          excludedInferenceProviders: read('excludedInferenceProviders', 'excludedProviders'),
          models: read('models', 'models'),
        },
        scope: search.scope,
      };
    };
    const headParams = {
      range: '90d' as const,
      dimension,
      filters: { ...providerFilters, models: ['acme/model'] },
      scope: 'org-1',
    };
    const query = serializeUsageBreakdownQuery(headParams);
    const serializedFilters = JSON.parse(
      new URLSearchParams(query).get('filters') ?? '{}'
    ) as Record<string, unknown>;
    expect(Object.keys(serializedFilters).sort()).toEqual([
      'excludedInferenceProviders',
      'inferenceProviders',
      'models',
    ]);
    expect(nMinusOneReader(query)).toEqual({
      range: '90d',
      dimension: 'inferenceProvider',
      filters: {
        inferenceProviders: ['bedrock'],
        excludedInferenceProviders: ['openai'],
        models: ['acme/model'],
      },
      scope: 'org-1',
    });
  });

  it('handles literal and malformed percent sequences in filters', () => {
    const pctFilters = { ...clearUsageFilters(), models: ['100%'], excludedModels: ['50%20off'] };
    const filtersJson = JSON.stringify({ models: ['100%'], excludedModels: ['50%20off'] });
    expect(parseUsageBreakdownQuery({ filters: filtersJson }).filters).toEqual(pctFilters);
    const query = serializeUsageBreakdownQuery({ ...params, filters: pctFilters });
    expect(parseSerialized(query)).toEqual({ ...params, filters: pctFilters });
    for (const filters of ['%', '%E0%A4%A']) {
      expect(() => parseUsageBreakdownQuery({ filters })).not.toThrow();
      expect(parseUsageBreakdownQuery({ filters }).filters).toEqual(clearUsageFilters());
    }
  });

  it('rejects schema-invalid JSON and unwraps repeated query parameters', () => {
    const invalid = ['{"models":"not-an-array"}', '{"models":[123]}', '["not-an-object"]', 'null'];
    const bad = [
      '{"inferenceProviders":"bedrock"}',
      '{"excludedInferenceProviders":[123]}',
      '{"providers":"bedrock"}',
      '{"excludedProviders":[123]}',
    ];
    const payloads = [...invalid, ...bad].flatMap(p => [p, encodeURIComponent(p)]);
    expect(payloads.map(filters => parseFilters(filters))).toEqual(
      payloads.map(() => clearUsageFilters())
    );
    const filtersJson = encodeURIComponent(JSON.stringify({ models: ['acme/model'] }));
    const repeated = parseUsageBreakdownQuery({
      range: ['7d', '90d'],
      dimension: ['model', 'feature'],
      filters: [filtersJson, encodeURIComponent('{"models":["other/model"]}')],
    });
    expect(repeated).toEqual({
      range: '7d',
      dimension: 'model',
      filters: { ...clearUsageFilters(), models: ['acme/model'] },
    });
    for (const input of [
      { range: [], dimension: [], filters: [] },
      { range: [''], dimension: [''], filters: [''] },
    ]) {
      expect(parseUsageBreakdownQuery(input)).toEqual(defaults);
    }
  });

  it('round-trips an optional scope token and keeps defaults clean', () => {
    expect(serializeUsageBreakdownQuery(params)).not.toContain('scope=');
    const withScope = { ...params, scope: 'org-1' };
    expect(parseSerialized(serializeUsageBreakdownQuery(withScope))).toEqual(withScope);
    expect(parseUsageBreakdownQuery({ scope: ['org-1', 'org-2'] }).scope).toBe('org-1');
    expect(parseUsageBreakdownQuery({ scope: [''] })).toEqual(defaults);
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
    expect(orgHref).not.toContain('scope=');
  });

  it('preserves non-default personal selections on the personal breakdown route', () => {
    const allUsage = buildUsageBreakdownHref({ kind: 'personal', includeOrgs: true }, params);
    expect(allUsage).toContain('/(app)/usage-breakdown?');
    expect(allUsage).toContain('&scope=all-usage');
    expect(allUsage).not.toContain('org=');
    const organization = buildUsageBreakdownHref(
      { kind: 'personal', includeOrgs: true, organizationId: 'org-2' },
      params
    );
    expect(organization).toContain('/(app)/usage-breakdown?');
    expect(organization).toContain('&scope=org-2');
    expect(organization).not.toContain('org=');
  });

  it('keeps &org= anchored to the page organization while carrying the selected scope', () => {
    const self = buildUsageBreakdownHref(
      { kind: 'organization', organizationId: 'org-page', orgWide: false },
      params,
      { pageOrganizationId: 'org-page' }
    );
    expect(self).toContain('&scope=self');
    expect(self).toContain('&org=org-page');

    const child = buildUsageBreakdownHref(
      { kind: 'organization', organizationId: 'org-child', orgWide: true },
      params,
      { pageOrganizationId: 'org-page' }
    );
    expect(child).toContain('&scope=org-child');
    expect(child).toContain('&org=org-page');
    expect(child).not.toContain('org=org-child');

    const allOrganizations = buildUsageBreakdownHref(
      { kind: 'all-organizations', organizationIds: ['org-page', 'org-child'] },
      params,
      { pageOrganizationId: 'org-page' }
    );
    expect(allOrganizations).toContain('&scope=all-orgs');
    expect(allOrganizations).toContain('&org=org-page');
    expect(allOrganizations).not.toContain('org=org-child');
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
    expect(formatUsageTableDimensionValue('inferenceProvider', 'bedrock', { locale: 'en' })).toBe(
      'Amazon Bedrock'
    );
    expect(
      formatUsageTableDimensionValue('model', 'anthropic/claude-sonnet-4', { locale: 'en' })
    ).toBe('anthropic/claude-sonnet-4');
    expect(formatUsageTableDimensionValue('project', '', { locale: 'en' })).toBe('');
  });
});
