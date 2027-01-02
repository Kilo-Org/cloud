/* eslint-disable max-lines -- the breakdown query and href contract shares this module with table formatting */
import { inferenceProviderName } from '@kilocode/app-shared/inference-provider-names';
import {
  createEmptyUsageFilters,
  USAGE_DIMENSION_FILTER_FIELDS,
  USAGE_FILTER_KEYS,
  USAGE_UI_DIMENSIONS,
} from '@kilocode/app-shared/utils';
import { type Href } from 'expo-router';
import { z } from 'zod';

import { type UsageTableRow } from '@/lib/hooks/use-usage-analytics';
import {
  DEFAULT_USAGE_RANGE,
  USAGE_RANGE_OPTIONS,
  type UsageRange,
} from '@/lib/hooks/usage-window';
import { collator } from '@/lib/intl-cache';

import {
  clearUsageFilters,
  toUsageAnalyticsFilterInput,
  type UsageDimension,
  type UsageFilters,
} from './usage-filters';
import { humanizeDimension } from './usage-format';
import {
  ORG_SCOPE_ALL_ORGS,
  orgSelectionToken,
  personalSelectionToken,
  type UsageScope,
} from './usage-scope';

/** Where the personal and organization detailed breakdown screens live. */
const PERSONAL_USAGE_BREAKDOWN_PATH = '/(app)/usage-breakdown';
export const ORGANIZATION_USAGE_BREAKDOWN_PATH =
  '/(app)/(tabs)/(3_profile)/organization/usage-breakdown';

export type UsageBreakdownDimension = UsageDimension | 'none';

export type UsageBreakdownParams = Readonly<{
  range: UsageRange;
  dimension: UsageBreakdownDimension;
  filters: UsageFilters;
  /** Scope token preserved from the usage screen; absent for the default scope. */
  scope?: string;
}>;

export type UsageTableSortKey =
  | 'datetime'
  | 'dimension'
  | 'cost'
  | 'requests'
  | 'inputTokens'
  | 'outputTokens';

type UsageTableSortDirection = 'asc' | 'desc';

export type UsageTableSort = Readonly<{
  key: UsageTableSortKey;
  direction: UsageTableSortDirection;
}>;

export const DEFAULT_USAGE_TABLE_SORT: UsageTableSort = {
  key: 'datetime',
  direction: 'desc',
};

/** The server's row cap for one table read; reaching it means the result may be truncated. */
export const USAGE_TABLE_ROW_LIMIT = 10_000;

const EncodedUsageFiltersSchema = z.record(z.string(), z.array(z.string()));

function firstQueryValue(value: string | string[] | undefined): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined || first === '' ? undefined : first;
}

function parseRange(value: string | undefined): UsageRange {
  return (
    USAGE_RANGE_OPTIONS.find(candidate => candidate.value === value)?.value ?? DEFAULT_USAGE_RANGE
  );
}

function parseDimension(value: string | undefined): UsageBreakdownDimension {
  if (value === 'none') {
    return 'none';
  }
  // A route saved before Provider meant the inference provider.
  if (value === 'provider') {
    return 'inferenceProvider';
  }
  return USAGE_UI_DIMENSIONS.find(candidate => candidate === value) ?? 'none';
}

const LEGACY_PROVIDER_FILTER_KEYS = [
  [
    USAGE_DIMENSION_FILTER_FIELDS.inferenceProvider.include,
    USAGE_DIMENSION_FILTER_FIELDS.provider.include,
  ],
  [
    USAGE_DIMENSION_FILTER_FIELDS.inferenceProvider.exclude,
    USAGE_DIMENSION_FILTER_FIELDS.provider.exclude,
  ],
] as const satisfies readonly (readonly [string, string])[];

function filtersFromRecord(record: Record<string, string[]>): UsageFilters {
  const filters = createEmptyUsageFilters();
  for (const key of USAGE_FILTER_KEYS) {
    const values = record[key];
    if (values !== undefined) {
      filters[key] = values;
    }
  }
  for (const [canonicalKey, legacyKey] of LEGACY_PROVIDER_FILTER_KEYS) {
    if (record[canonicalKey] === undefined) {
      const legacyValues = record[legacyKey];
      if (legacyValues !== undefined) {
        filters[canonicalKey] = legacyValues;
      }
    }
  }
  return filters;
}

function parseFiltersJson(candidate: string): UsageFilters | null {
  try {
    const result = EncodedUsageFiltersSchema.safeParse(JSON.parse(candidate));
    return result.success ? filtersFromRecord(result.data) : clearUsageFilters();
  } catch {
    return null;
  }
}

function parseFilters(value: string | undefined): UsageFilters {
  if (value === undefined) {
    return clearUsageFilters();
  }
  const direct = parseFiltersJson(value);
  if (direct !== null) {
    return direct;
  }
  try {
    return parseFiltersJson(decodeURIComponent(value)) ?? clearUsageFilters();
  } catch {
    return clearUsageFilters();
  }
}

/** The query string that carries the usage screen's range and filters to the table. */
export function serializeUsageBreakdownQuery(params: UsageBreakdownParams): string {
  const parts = [
    `range=${encodeURIComponent(params.range)}`,
    `dimension=${encodeURIComponent(params.dimension)}`,
  ];
  const filterInput = toUsageAnalyticsFilterInput(params.filters);
  if (Object.keys(filterInput).length > 0) {
    parts.push(`filters=${encodeURIComponent(JSON.stringify(filterInput))}`);
  }
  if (params.scope !== undefined && params.scope !== '') {
    parts.push(`scope=${encodeURIComponent(params.scope)}`);
  }
  return parts.join('&');
}

type UsageBreakdownQueryInput = Readonly<{
  range?: string | string[];
  dimension?: string | string[];
  filters?: string | string[];
  scope?: string | string[];
}>;

/** Reads the breakdown route's query parameters, falling back to the defaults. */
export function parseUsageBreakdownQuery(input: UsageBreakdownQueryInput): UsageBreakdownParams {
  const scope = firstQueryValue(input.scope);
  return {
    range: parseRange(firstQueryValue(input.range)),
    dimension: parseDimension(firstQueryValue(input.dimension)),
    filters: parseFilters(firstQueryValue(input.filters)),
    ...(scope === undefined ? {} : { scope }),
  };
}

function paramsWithScope(
  params: UsageBreakdownParams,
  scope: string | undefined
): UsageBreakdownParams {
  if (scope === undefined) {
    if (params.scope === undefined) {
      return params;
    }
    const { range, dimension, filters } = params;
    return { range, dimension, filters };
  }
  return { ...params, scope };
}

type UsageBreakdownHrefOptions = Readonly<{
  /** The page organization the breakdown stays anchored to in organization context. */
  pageOrganizationId?: string;
}>;

/** The route href for one scope's detailed breakdown screen. */
export function buildUsageBreakdownHref(
  scope: UsageScope,
  params: UsageBreakdownParams,
  options: UsageBreakdownHrefOptions = {}
): Href {
  if (scope.kind === 'personal') {
    const query = serializeUsageBreakdownQuery(
      paramsWithScope(params, personalSelectionToken(scope))
    );
    return `${PERSONAL_USAGE_BREAKDOWN_PATH}?${query}` as Href;
  }
  const pageOrganizationId =
    options.pageOrganizationId ??
    (scope.kind === 'organization' ? scope.organizationId : scope.organizationIds[0]);
  const scopeToken =
    scope.kind === 'organization'
      ? orgSelectionToken(scope, pageOrganizationId ?? '')
      : ORG_SCOPE_ALL_ORGS;
  const query = serializeUsageBreakdownQuery(paramsWithScope(params, scopeToken));
  const org =
    pageOrganizationId === undefined ? '' : `&org=${encodeURIComponent(pageOrganizationId)}`;
  return `${ORGANIZATION_USAGE_BREAKDOWN_PATH}?${query}${org}` as Href;
}

/** Clears a dimension sort once grouping switches to none. */
export function normalizeUsageTableSort(
  sort: UsageTableSort,
  dimension: UsageBreakdownDimension
): UsageTableSort {
  if (dimension === 'none' && sort.key === 'dimension') {
    return DEFAULT_USAGE_TABLE_SORT;
  }
  return sort;
}

function compareText(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function dimensionValue(row: UsageTableRow, dimension: UsageDimension): string {
  return row.dimensions[dimension] ?? '';
}

type FormatDimensionValueOptions = Readonly<{
  locale: string;
  userLabels?: ReadonlyMap<string, string>;
}>;

const DEFAULT_FORMAT_OPTIONS: FormatDimensionValueOptions = { locale: 'en' };

type SortEntry = Readonly<{
  index: number;
  row: UsageTableRow;
  label: string | null;
}>;

type ComparePrimaryContext = Readonly<{
  key: UsageTableSortKey;
  labelCollator: Intl.Collator | null;
}>;

function comparePrimary(
  left: SortEntry,
  right: SortEntry,
  { key, labelCollator }: ComparePrimaryContext
): number {
  switch (key) {
    case 'datetime': {
      return compareText(left.row.datetime, right.row.datetime);
    }
    case 'dimension': {
      if (labelCollator === null) {
        return 0;
      }
      return labelCollator.compare(left.label ?? '', right.label ?? '');
    }
    case 'cost': {
      return left.row.costMicrodollars - right.row.costMicrodollars;
    }
    case 'requests': {
      return left.row.requestCount - right.row.requestCount;
    }
    case 'inputTokens': {
      return left.row.inputTokens - right.row.inputTokens;
    }
    case 'outputTokens': {
      return left.row.outputTokens - right.row.outputTokens;
    }
    default: {
      return 0;
    }
  }
}

function dimensionSignature(row: UsageTableRow): string {
  const keys = Object.keys(row.dimensions);
  if (keys.length === 0) {
    return '';
  }
  if (keys.length === 1) {
    const key = keys[0] ?? '';
    return `${key}:${row.dimensions[key] ?? ''}`;
  }
  keys.sort();
  let signature = '';
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index] ?? '';
    if (index > 0) {
      signature += '|';
    }
    signature += `${key}:${row.dimensions[key] ?? ''}`;
  }
  return signature;
}

function compareTieBreak(
  left: SortEntry,
  right: SortEntry,
  signatureOf: (entry: SortEntry) => string
): number {
  const primary =
    compareText(left.row.datetime, right.row.datetime) ||
    left.row.costMicrodollars - right.row.costMicrodollars ||
    left.row.requestCount - right.row.requestCount ||
    left.row.inputTokens - right.row.inputTokens ||
    left.row.outputTokens - right.row.outputTokens;
  if (primary !== 0) {
    return primary;
  }
  return compareText(signatureOf(left), signatureOf(right));
}

/**
 * Returns a new array sorted by the selected column. Ties keep a fixed
 * chronological, cost and dimension order so every platform renders the same
 * rows for the same answer.
 */
// eslint-disable-next-line max-params -- the sort, grouping dimension and label formatting are independent inputs
export function sortUsageTableRows(
  rows: readonly UsageTableRow[],
  sort: UsageTableSort,
  dimension: UsageBreakdownDimension,
  formatOptions: FormatDimensionValueOptions = DEFAULT_FORMAT_OPTIONS
): UsageTableRow[] {
  if (rows.length <= 1) {
    return [...rows];
  }
  const active = normalizeUsageTableSort(sort, dimension);
  const direction = active.direction === 'asc' ? 1 : -1;
  const dimensionColumn = active.key === 'dimension' && dimension !== 'none' ? dimension : null;
  const labelCollator =
    dimensionColumn === null ? null : collator(formatOptions.locale, { sensitivity: 'base' });
  const labelCache =
    dimensionColumn === 'feature' ||
    dimensionColumn === 'mode' ||
    dimensionColumn === 'inferenceProvider'
      ? new Map<string, string>()
      : null;
  let signatures: (string | undefined)[] | null = null;
  const signatureOf = (entry: SortEntry): string => {
    const cache = (signatures ??= Array.from<string | undefined>({ length: rows.length }));
    const cached = cache[entry.index];
    if (cached !== undefined) {
      return cached;
    }
    const signature = dimensionSignature(entry.row);
    cache[entry.index] = signature;
    return signature;
  };
  const entries: SortEntry[] = rows.map((row, index) => {
    if (dimensionColumn === null) {
      return { index, row, label: null };
    }
    const rawValue = dimensionValue(row, dimensionColumn);
    if (rawValue === '') {
      return { index, row, label: '' };
    }
    if (labelCache === null) {
      return {
        index,
        row,
        label: formatUsageTableDimensionValue(dimensionColumn, rawValue, formatOptions),
      };
    }
    const cached = labelCache.get(rawValue);
    if (cached !== undefined) {
      return { index, row, label: cached };
    }
    const label = formatUsageTableDimensionValue(dimensionColumn, rawValue, formatOptions);
    labelCache.set(rawValue, label);
    return { index, row, label };
  });
  return entries
    .sort((left, right) => {
      const primary = comparePrimary(left, right, {
        key: active.key,
        labelCollator,
      });
      if (primary !== 0) {
        return primary * direction;
      }
      return compareTieBreak(left, right, signatureOf);
    })
    .map(entry => entry.row);
}

/** The localized cell text for one row dimension value. */
export function formatUsageTableDimensionValue(
  dimension: UsageDimension,
  value: string,
  { locale, userLabels }: FormatDimensionValueOptions
): string {
  if (value === '') {
    return '';
  }
  if (dimension === 'feature' || dimension === 'mode') {
    return humanizeDimension(value, locale);
  }
  if (dimension === 'inferenceProvider') {
    return inferenceProviderName(value);
  }
  if (dimension === 'user') {
    return userLabels?.get(value) ?? value;
  }
  return value;
}
