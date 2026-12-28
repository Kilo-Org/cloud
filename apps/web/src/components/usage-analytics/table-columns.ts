import {
  formatIsoDateString_UsaDateOnlyFormat,
  formatIsoDateTime_UsaDateHourFormat,
  formatIsoHourString_UsaHourFormat,
  formatLargeNumber,
} from '@/lib/utils';
import type { UsageTableRow } from '@/components/usage/UsageTableBase';
import { formatDollarsFromMicrodollars } from './format';
import {
  DIMENSION_LABELS,
  type CostSource,
  type Dimension,
  type Granularity,
  type PeriodOption,
} from './types';

export type UsageTableColumnSpec = {
  key: string;
  /** Header shown in the Detailed Breakdown table. */
  label: string;
  /** Header shown in the exported CSV when it differs from the table label. */
  csvHeader?: string;
  align?: 'left' | 'right';
  render?: (value: unknown, row: UsageTableRow) => string;
  sortAccessor?: (row: UsageTableRow) => string | number | null | undefined;
  /** Unformatted value emitted for this column in the exported CSV. */
  csvValue: (row: UsageTableRow) => string;
};

type ColumnSpecArgs = {
  groupBy: Dimension[];
  granularity: Granularity;
  period: PeriodOption;
  costSource: CostSource;
  labelForDimensionValue: (dim: Dimension, value: string) => string;
};

/**
 * Render the bucket datetime for CSV. Hourly buckets keep the full ISO
 * timestamp; coarser buckets are trimmed to the relevant prefix so the
 * value stays readable and sorts lexically as chronologically in a
 * spreadsheet.
 */
function datetimeForCsv(isoValue: string, granularity: Granularity): string {
  switch (granularity) {
    case 'hour':
      return isoValue;
    case 'day':
    case 'week':
      return isoValue.slice(0, 10);
    case 'month':
      return isoValue.slice(0, 7);
  }
}

function datetimeHeaderFor(granularity: Granularity): string {
  switch (granularity) {
    case 'hour':
      return 'Hour';
    case 'week':
      return 'Week';
    case 'month':
      return 'Month';
    case 'day':
      return 'Date';
  }
}

/**
 * Canonical column specification shared by the Detailed Breakdown table and the
 * CSV exporter so column order, headers, and value projections cannot drift.
 */
export function buildUsageTableColumnSpecs({
  groupBy,
  granularity,
  period,
  costSource,
  labelForDimensionValue,
}: ColumnSpecArgs): UsageTableColumnSpec[] {
  const datetimeHeader = datetimeHeaderFor(granularity);
  const renderDatetime = (value: unknown): string => {
    const v = value as string;
    if (granularity !== 'hour') return formatIsoDateString_UsaDateOnlyFormat(v);
    if (period === 'today' || period === 'yesterday') {
      return formatIsoHourString_UsaHourFormat(v);
    }
    return formatIsoDateTime_UsaDateHourFormat(v);
  };

  return [
    {
      key: 'datetime',
      label: datetimeHeader,
      render: renderDatetime,
      sortAccessor: row => (row.datetime as string) ?? '',
      csvValue: row => datetimeForCsv(row.datetime as string, granularity),
    },
    ...groupBy.map((d): UsageTableColumnSpec => {
      const label = DIMENSION_LABELS[d];
      return {
        key: `dim_${d}`,
        label,
        render: (_v, row) => {
          const dims = (row.dimensions as Record<string, string>) ?? {};
          const rawVal = dims[d];
          if (rawVal == null || (d !== 'project' && rawVal === '')) return '—';
          return labelForDimensionValue(d, rawVal);
        },
        sortAccessor: row => {
          const dims = (row.dimensions as Record<string, string>) ?? {};
          const rawVal = dims[d];
          if (rawVal == null || (d !== 'project' && rawVal === '')) return '';
          return labelForDimensionValue(d, rawVal);
        },
        csvValue: row => {
          const dims = (row.dimensions as Record<string, string>) ?? {};
          const raw = dims[d] ?? '';
          return raw ? labelForDimensionValue(d, raw) : '';
        },
      };
    }),
    {
      key: 'costMicrodollars',
      label: costSource === 'market' ? 'Estimated Market Cost' : 'Cost',
      csvHeader: costSource === 'market' ? 'Estimated Market Cost (USD)' : 'Cost (USD)',
      align: 'right',
      render: value => formatDollarsFromMicrodollars(value as number),
      sortAccessor: row => (row.costMicrodollars as number) ?? 0,
      csvValue: row => Number(((row.costMicrodollars as number) / 1_000_000).toFixed(6)).toString(),
    },
    {
      key: 'requestCount',
      label: 'Requests',
      align: 'right',
      render: value => formatLargeNumber(value as number),
      sortAccessor: row => (row.requestCount as number) ?? 0,
      csvValue: row => String(row.requestCount ?? 0),
    },
    {
      key: 'inputTokens',
      label: 'Input Tokens',
      align: 'right',
      render: value => formatLargeNumber(value as number, true),
      sortAccessor: row => (row.inputTokens as number) ?? 0,
      csvValue: row => String(row.inputTokens ?? 0),
    },
    {
      key: 'outputTokens',
      label: 'Output Tokens',
      align: 'right',
      render: value => formatLargeNumber(value as number, true),
      sortAccessor: row => (row.outputTokens as number) ?? 0,
      csvValue: row => String(row.outputTokens ?? 0),
    },
  ];
}
