import { csvField, downloadCsv } from '@/lib/admin-csv';
import { buildUsageTableColumnSpecs } from './table-columns';
import {
  type CostSource,
  type Dimension,
  type Granularity,
  type PeriodOption,
  type UsageTable,
} from './types';

type UsageTableRow = UsageTable['rows'][number];

function buildFilename(period: PeriodOption, groupBy: Dimension[]): string {
  const today = new Date().toISOString().slice(0, 10);
  const groupSuffix = groupBy.length > 0 ? `-by-${groupBy.join('-')}` : '';
  return `usage-${period}${groupSuffix}-${today}.csv`;
}

type ExportArgs = {
  rows: UsageTableRow[];
  groupBy: Dimension[];
  granularity: Granularity;
  period: PeriodOption;
  costSource: CostSource;
  labelForDimensionValue: (dim: Dimension, value: string) => string;
};

/**
 * Build and download the "Detailed Breakdown" CSV matching the columns the
 * user currently sees in the usage table. Cost is emitted as a raw dollar
 * amount and token/request counts as raw integers, so the CSV is immediately
 * usable for spreadsheet analysis without having to undo human-readable
 * formatting.
 */
export function exportUsageTableToCsv({
  rows,
  groupBy,
  granularity,
  period,
  costSource,
  labelForDimensionValue,
}: ExportArgs): void {
  if (rows.length === 0) return;

  const columns = buildUsageTableColumnSpecs({
    groupBy,
    granularity,
    period,
    costSource,
    labelForDimensionValue,
  });
  const headers = columns.map(column => column.csvHeader ?? column.label);

  const lines: string[] = [headers.map(csvField).join(',')];
  for (const row of rows) {
    const values = columns.map(column => column.csvValue(row));
    lines.push(values.map(csvField).join(','));
  }

  downloadCsv(lines.join('\n'), buildFilename(period, groupBy));
}
