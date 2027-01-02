import { File, Paths } from 'expo-file-system';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { type UsageTable, type UsageTableRow } from '@/lib/hooks/use-usage-analytics';
import { type UsageRange } from '@/lib/hooks/usage-window';
import { type ShareCancelled, shareLocalFile } from '@/lib/share-remote-file';
import { registerTempFile } from '@/lib/temp-file-registry';

import { type UsageDimension } from './usage-filters';

const FORMULA_INJECTION_BOUNDARY = /(^|;)(\s*[=+\-@\t\r])/g;
const CSV_QUOTE_PATTERN = /[",;\r\n]/;
const CSV_EXPORT_BATCH_SIZE = 250;
const CSV_ENCODER = new TextEncoder();

/** One field that a spreadsheet cannot interpret as a formula or a new column. */
export function escapeCsvField(value: string): string {
  const safe = value.replace(FORMULA_INJECTION_BOUNDARY, "$1'$2");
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
  inferenceProvider: 'Provider',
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

function formatCsvHeaderLine(
  labels: UsageCsvLabels,
  groupBy: readonly UsageDimension[],
  granularity: UsageTable['effectiveGranularity']
): string {
  const headers = [
    labels.datetime(granularity),
    ...groupBy.map(dimension => labels.dimension(dimension)),
    labels.cost,
    labels.requests,
    labels.inputTokens,
    labels.outputTokens,
  ];
  return headers.map(value => escapeCsvField(value)).join(',');
}

type CsvRowFormat = Readonly<{
  groupBy: readonly UsageDimension[];
  granularity: UsageTable['effectiveGranularity'];
  labelForDimensionValue: (dimension: UsageDimension, value: string) => string;
}>;

function formatCsvRowLine(row: UsageTableRow, format: CsvRowFormat): string {
  const dimensions = row.dimensions;
  const values = [
    datetimeForCsv(row.datetime, format.granularity),
    ...format.groupBy.map(dimension => {
      const raw = dimensions[dimension] ?? '';
      return raw === '' ? '' : format.labelForDimensionValue(dimension, raw);
    }),
    usdForCsv(row.costMicrodollars),
    String(row.requestCount),
    String(row.inputTokens),
    String(row.outputTokens),
  ];
  return values.map(value => escapeCsvField(value)).join(',');
}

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
  const rowFormat: CsvRowFormat = { groupBy, granularity, labelForDimensionValue };
  const lines: string[] = [formatCsvHeaderLine(labels, groupBy, granularity)];
  for (const row of rows) {
    lines.push(formatCsvRowLine(row, rowFormat));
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

function yieldToMacrotask(): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, 0);
  });
}

async function abortWriterQuietly(
  writer: WritableStreamDefaultWriter<Uint8Array> | null
): Promise<void> {
  if (writer === null) {
    return;
  }
  try {
    await writer.abort();
  } catch {
    // The original failure or cancellation is what the caller must observe.
  }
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
  const {
    rows,
    groupBy,
    granularity,
    labelForDimensionValue,
    labels = DEFAULT_CSV_LABELS,
  } = tableArgs;
  const baseFilename = filename ?? buildUsageCsvFilename({ range, groupBy });
  const file = new File(Paths.cache, uniqueCacheFilename(baseFilename));
  let writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  try {
    if (!isCurrent()) {
      return 'cancelled';
    }
    const rowFormat: CsvRowFormat = { groupBy, granularity, labelForDimensionValue };
    file.create({ intermediates: true, overwrite: true });
    writer = file.writableStream().getWriter();
    // eslint-disable-next-line no-await-in-loop -- the header is written before any row batch can be streamed
    await writer.write(CSV_ENCODER.encode(formatCsvHeaderLine(labels, groupBy, granularity)));
    let cancelled = false;
    for (let start = 0; start < rows.length; start += CSV_EXPORT_BATCH_SIZE) {
      const end = Math.min(start + CSV_EXPORT_BATCH_SIZE, rows.length);
      const batchLines: string[] = [];
      for (let index = start; index < end; index += 1) {
        const row = rows[index];
        if (row !== undefined) {
          batchLines.push(formatCsvRowLine(row, rowFormat));
        }
      }
      // eslint-disable-next-line no-await-in-loop -- each bounded batch is written after the previous one completes
      await writer.write(CSV_ENCODER.encode(`\n${batchLines.join('\n')}`));
      if (end < rows.length) {
        // eslint-disable-next-line no-await-in-loop -- yielding between batches keeps the JS thread responsive
        await yieldToMacrotask();
        if (!isCurrent()) {
          cancelled = true;
          break;
        }
      }
    }
    if (cancelled) {
      await abortWriterQuietly(writer);
      writer = null;
      deleteQuietly(file);
      return 'cancelled';
    }
    await writer.close();
    writer = null;
    if (!isCurrent()) {
      deleteQuietly(file);
      return 'cancelled';
    }
    const outcome = await shareLocalFile(file.uri, { mimeType: 'text/csv' });
    if (outcome === 'cancelled') {
      deleteQuietly(file);
      return 'cancelled';
    }
    registerTempFile(file.uri);
    return undefined;
  } catch (error) {
    if (writer !== null) {
      await abortWriterQuietly(writer);
      writer = null;
    }
    deleteQuietly(file);
    if (!isCurrent()) {
      return 'cancelled';
    }
    throw error;
  }
}
