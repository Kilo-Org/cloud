import { File, Paths } from 'expo-file-system';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { type UsageTable, type UsageTableRow } from '@/lib/hooks/use-usage-analytics';
import { type UsageRange } from '@/lib/hooks/usage-window';
import { type ShareCancelled, shareLocalFile } from '@/lib/share-remote-file';
import { registerTempFile } from '@/lib/temp-file-registry';

import { type UsageDimension } from './usage-filters';

const FORMULA_INJECTION_PREFIX = /^\s*[=+\-@\t\r]/;
const CSV_QUOTE_PATTERN = /[",\r\n]/;

/** One field that a spreadsheet cannot interpret as a formula or a new column. */
export function escapeCsvField(value: string): string {
  const safe = FORMULA_INJECTION_PREFIX.test(value) ? `'${value}` : value;
  if (!CSV_QUOTE_PATTERN.test(safe)) {
    return safe;
  }
  return `"${safe.replaceAll('"', '""')}"`;
}

type UsageCsvLabels = Readonly<{
  datetime: (granularity: UsageTable['effectiveGranularity']) => string;
  dimension: (dimension: UsageDimension) => string;
  cost: string;
  requests: string;
  inputTokens: string;
  outputTokens: string;
}>;

const DEFAULT_DIMENSION_LABELS = {
  feature: 'Feature',
  model: 'Model',
  mode: 'Mode',
  user: 'User',
  provider: 'Provider',
  project: 'Project',
} satisfies Record<UsageDimension, string>;

function defaultDatetimeLabel(granularity: UsageTable['effectiveGranularity']): string {
  switch (granularity) {
    case 'hour': {
      return 'Hour';
    }
    case 'day': {
      return 'Date';
    }
    case 'week': {
      return 'Week';
    }
    case 'month': {
      return 'Month';
    }
    default: {
      return 'Date';
    }
  }
}

const DEFAULT_CSV_LABELS: UsageCsvLabels = {
  datetime: defaultDatetimeLabel,
  dimension: dimension => DEFAULT_DIMENSION_LABELS[dimension],
  cost: 'Cost (USD)',
  requests: 'Requests',
  inputTokens: 'Input Tokens',
  outputTokens: 'Output Tokens',
};

function datetimeForCsv(value: string, granularity: UsageTable['effectiveGranularity']): string {
  switch (granularity) {
    case 'hour': {
      return value;
    }
    case 'day': {
      return value.slice(0, 10);
    }
    case 'week': {
      return value.slice(0, 10);
    }
    case 'month': {
      return value.slice(0, 7);
    }
    default: {
      return value;
    }
  }
}

function usdForCsv(microdollars: number): string {
  return Number((microdollars / 1_000_000).toFixed(6)).toString();
}

type UsageTableCsvArgs = Readonly<{
  rows: readonly UsageTableRow[];
  groupBy: readonly UsageDimension[];
  granularity: UsageTable['effectiveGranularity'];
  labelForDimensionValue: (dimension: UsageDimension, value: string) => string;
  labels?: UsageCsvLabels;
}>;

/**
 * Builds the spreadsheet-safe CSV matching the visible table columns. The cost
 * is written as a decimal USD amount, and request and token counts stay raw
 * integers so the file is usable without undoing display formatting.
 */
export function buildUsageTableCsv({
  rows,
  groupBy,
  granularity,
  labelForDimensionValue,
  labels = DEFAULT_CSV_LABELS,
}: UsageTableCsvArgs): string {
  const headers = [
    labels.datetime(granularity),
    ...groupBy.map(dimension => labels.dimension(dimension)),
    labels.cost,
    labels.requests,
    labels.inputTokens,
    labels.outputTokens,
  ];
  const lines: string[] = [headers.map(value => escapeCsvField(value)).join(',')];
  for (const row of rows) {
    const dimensions = row.dimensions;
    const values = [
      datetimeForCsv(row.datetime, granularity),
      ...groupBy.map(dimension => {
        const raw = dimensions[dimension] ?? '';
        return raw === '' ? '' : labelForDimensionValue(dimension, raw);
      }),
      usdForCsv(row.costMicrodollars),
      String(row.requestCount),
      String(row.inputTokens),
      String(row.outputTokens),
    ];
    lines.push(values.map(value => escapeCsvField(value)).join(','));
  }
  return lines.join('\n');
}

export function buildUsageCsvFilename({
  range,
  groupBy,
  date = new Date(),
}: Readonly<{
  range: UsageRange;
  groupBy: readonly UsageDimension[];
  date?: Date;
}>): string {
  const groupSuffix = groupBy.length > 0 ? `-by-${groupBy.join('-')}` : '';
  return `usage-${range}${groupSuffix}-${date.toISOString().slice(0, 10)}.csv`;
}

type ExportUsageTableCsvArgs = UsageTableCsvArgs &
  Readonly<{
    range: UsageRange;
    filename?: string;
  }>;

/** One process-wide counter, so two attempts in the same millisecond differ. */
let exportAttemptCounter = 0;

function deleteQuietly(file: { delete: () => void }): void {
  try {
    file.delete();
  } catch {
    // The failure path already reported the share error; a missing file is fine.
  }
}

function uniqueCacheFilename(filename: string): string {
  exportAttemptCounter += 1;
  const token = `${exportAttemptCounter.toString(36)}${Date.now().toString(36)}`;
  const extensionStart = filename.lastIndexOf('.');
  if (extensionStart <= 0 || extensionStart === filename.length - 1) {
    return `${filename}-${token}`;
  }
  return `${filename.slice(0, extensionStart)}-${token}${filename.slice(extensionStart)}`;
}

/**
 * Writes the table to a cache file under a fresh name per attempt, hands it to
 * the platform share sheet and registers the file for the temp-file reap. A
 * failed share removes the attempt's own file before rethrowing so the failure
 * copy can report the cause, while an earlier share's file stays readable.
 */
export async function exportUsageTableCsv({
  range,
  filename,
  ...tableArgs
}: ExportUsageTableCsvArgs): Promise<ShareCancelled | undefined> {
  const epoch = currentAuthEpoch();
  const isCurrent = (): boolean => isCurrentAuthEpoch(epoch) && !isSignOutActive();
  if (!isCurrent()) {
    return 'cancelled';
  }
  const content = buildUsageTableCsv(tableArgs);
  const baseFilename = filename ?? buildUsageCsvFilename({ range, groupBy: tableArgs.groupBy });
  const file = new File(Paths.cache, uniqueCacheFilename(baseFilename));
  try {
    await file.write(content);
    if (!isCurrent()) {
      deleteQuietly(file);
      return 'cancelled';
    }
    const outcome = await shareLocalFile(file.uri, { mimeType: 'text/csv' });
    if (outcome === 'cancelled' || !isCurrent()) {
      deleteQuietly(file);
      return 'cancelled';
    }
    registerTempFile(file.uri);
    return undefined;
  } catch (error) {
    deleteQuietly(file);
    if (!isCurrent()) {
      return 'cancelled';
    }
    throw error;
  }
}
