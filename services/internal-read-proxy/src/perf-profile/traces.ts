import {
  PERF_PROFILE_MAX_SPAN_ID_CHARS,
  PERF_PROFILE_MAX_SPANS,
  PERF_PROFILE_MAX_SYMBOL_CHARS,
  PERF_PROFILE_MAX_SERVICE_CHARS,
  PERF_PROFILE_MAX_TRACE_ID_CHARS,
  PERF_PROFILE_MAX_TRACE_RECORDS,
  type InternalReadProxyTraceRecord,
  type InternalReadProxyTraceSpan,
  type InternalReadProxyTraceWaterfall,
} from '@kilocode/sts-contracts';
import { z } from 'zod';

/**
 * Projects Sentry Discover span rows (Sentry/OTel trace data) into the bounded trace-waterfall
 * contract. Every emitted string is redacted and every record is capped. Malformed rows (missing or
 * invalid trace id, span id, or duration) are counted as incomplete and skipped, returning `null`
 * only when all rows are incomplete; schema violations, non-object rows, and overly large traces
 * fail closed (`null`).
 */

const MAX_UPSTREAM_ROWS = 2_000;
const MAX_DURATION_MS = 86_400_000;
const MAX_LINE = 10_000_000;
const MEMO_MAX_ENTRIES = 2_048;
const MEMO_MAX_CHARS = 256;
const REPO_PATH_PREFIXES = ['apps/', 'services/', 'packages/'] as const;
const SentrySpansResponseSchema = z.object({
  data: z.array(z.unknown()).max(MAX_UPSTREAM_ROWS),
});

type SentrySpanRow = Readonly<Record<string, unknown>>;

function readScalar(row: SentrySpanRow, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = row[key];
    if (value === null || value === undefined) continue;
    if (typeof value === 'string' && value.trim().length > 0) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

function readDurationMs(row: SentrySpanRow): number | undefined {
  for (const key of ['duration', 'span.duration', 'duration_ms', 'durationMs']) {
    const value = row[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function truncate(value: string, maxChars: number): string {
  return value.trim().slice(0, maxChars);
}

function normalizeText(value: string, redact: (text: string) => string, maxChars: number): string {
  return truncate(redact(value), maxChars);
}

type SpanRedactors = {
  field: (text: string) => string;
  spanId: (text: string) => string;
  fileSegment: (text: string) => string;
};

function createBoundedRedactor(redact: (text: string) => string): (text: string) => string {
  const memo = new Map<string, string>();
  return text => {
    if (text.length > MEMO_MAX_CHARS) return redact(text);
    const hit = memo.get(text);
    if (hit !== undefined) return hit;
    const result = redact(text);
    if (memo.size < MEMO_MAX_ENTRIES) memo.set(text, result);
    return result;
  };
}

function normalizeFile(value: string, redact: (text: string) => string): string | undefined {
  let path = value.trim().replaceAll('\\', '/');
  path = path.replace(/^file:\/\/\/?/i, '').replace(/^webpack:\/\/\/?/i, '');
  for (const prefix of REPO_PATH_PREFIXES) {
    if (path.startsWith(prefix)) break;
    const nested = path.lastIndexOf(`/${prefix}`);
    if (nested !== -1) {
      path = path.slice(nested + 1);
      break;
    }
  }
  if (path.startsWith('./')) path = path.slice(2);
  const redacted = path
    .split('/')
    .map(segment => (segment.length === 0 ? segment : redact(segment)))
    .join('/');
  const safe = truncate(redacted, PERF_PROFILE_MAX_SYMBOL_CHARS);
  return safe.length === 0 ? undefined : safe;
}

function projectSpan(
  row: SentrySpanRow,
  allowedProjects: ReadonlySet<string>,
  redact: SpanRedactors
): { span: InternalReadProxyTraceSpan; traceId: string } | 'incomplete' | 'skip' {
  const traceId = readScalar(row, ['trace', 'trace_id', 'traceId', 'trace.id']);
  const rawSpanId = readScalar(row, ['span_id', 'spanId', 'span.id', 'id', 'event_id']);
  const durationMs = readDurationMs(row);
  if (traceId === undefined || rawSpanId === undefined || durationMs === undefined) {
    return 'incomplete';
  }
  if (!(durationMs >= 0 && durationMs <= MAX_DURATION_MS)) return 'incomplete';

  const projectMarkers = ['project', 'project.name', 'project.slug']
    .map(key => {
      const value = row[key];
      if (typeof value === 'string' && value.trim().length > 0) return value.trim().toLowerCase();
      return undefined;
    })
    .filter((value): value is string => value !== undefined);
  if (projectMarkers.length === 0 || !projectMarkers.some(marker => allowedProjects.has(marker))) {
    return 'skip';
  }

  const safeTraceId = normalizeText(traceId, redact.field, PERF_PROFILE_MAX_TRACE_ID_CHARS);
  const safeSpanId = normalizeText(rawSpanId, redact.spanId, PERF_PROFILE_MAX_SPAN_ID_CHARS);
  if (safeTraceId.length === 0 || safeSpanId.length === 0) return 'incomplete';

  const rawName =
    readScalar(row, [
      'span.description',
      'description',
      'span.name',
      'spanName',
      'span.op',
      'op',
      'transaction',
    ]) ?? 'unknown';
  const rawService =
    readScalar(row, ['project', 'project.name', 'project.slug', 'service']) ?? 'unknown';
  const name = normalizeText(rawName, redact.field, PERF_PROFILE_MAX_SYMBOL_CHARS) || 'unknown';
  const service =
    normalizeText(rawService, redact.field, PERF_PROFILE_MAX_SERVICE_CHARS) || 'unknown';

  const rawParent = readScalar(row, [
    'parent_span',
    'parent_span_id',
    'parentSpanId',
    'parent_span.id',
  ]);
  let parentSpanId: string | undefined;
  if (rawParent !== undefined) {
    const normalizedParent = normalizeText(
      rawParent,
      redact.spanId,
      PERF_PROFILE_MAX_SPAN_ID_CHARS
    );
    if (normalizedParent.length > 0 && normalizedParent !== safeSpanId) {
      parentSpanId = normalizedParent;
    }
  }

  const rawFile = readScalar(row, ['code.filepath', 'file', 'filename', 'abs_path']);
  const file = rawFile === undefined ? undefined : normalizeFile(rawFile, redact.fileSegment);
  const rawLine = readScalar(row, ['code.lineno', 'line', 'lineno']);
  const parsedLine = rawLine === undefined ? undefined : Number(rawLine);
  const line =
    parsedLine !== undefined &&
    Number.isInteger(parsedLine) &&
    parsedLine > 0 &&
    parsedLine <= MAX_LINE
      ? parsedLine
      : undefined;

  const base = {
    count: 1,
    name,
    p95Ms: durationMs,
    service,
    spanId: safeSpanId,
  };
  return {
    span: {
      ...base,
      ...(file === undefined ? {} : { file }),
      ...(line === undefined ? {} : { line }),
      ...(parentSpanId === undefined ? {} : { parentSpanId }),
    },
    traceId: safeTraceId,
  };
}

export function projectSentrySpans(
  payloads: readonly unknown[],
  allowedProjects: ReadonlySet<string>,
  redact: (text: string) => string
): InternalReadProxyTraceWaterfall | null {
  const redactors: SpanRedactors = {
    field: createBoundedRedactor(redact),
    spanId: createBoundedRedactor(redact),
    fileSegment: createBoundedRedactor(redact),
  };
  const traces = new Map<string, Map<string, InternalReadProxyTraceSpan>>();
  const traceOrder: string[] = [];
  let totalRows = 0;
  let incompleteRows = 0;
  for (const payload of payloads) {
    const parsed = SentrySpansResponseSchema.safeParse(payload);
    if (!parsed.success) return null;
    for (const rawRow of parsed.data.data) {
      if (rawRow === null || typeof rawRow !== 'object' || Array.isArray(rawRow)) return null;
      totalRows += 1;
      const projected = projectSpan(rawRow as SentrySpanRow, allowedProjects, redactors);
      if (projected === 'incomplete') {
        incompleteRows += 1;
        continue;
      }
      if (projected === 'skip') continue;
      const { span, traceId } = projected;
      let spans = traces.get(traceId);
      if (spans === undefined) {
        spans = new Map<string, InternalReadProxyTraceSpan>();
        traces.set(traceId, spans);
        traceOrder.push(traceId);
      }
      // Keep one entry per span id; Sentry may page the same span id, and the waterfall counts
      // same-name spans within a trace, not duplicate transport copies of the exact same span.
      spans.set(`${span.spanId}\0${span.name}`, span);
      if (spans.size > PERF_PROFILE_MAX_SPANS) return null;
    }
  }

  if (totalRows > 0 && incompleteRows === totalRows) return null;
  const records: InternalReadProxyTraceRecord[] = [];
  for (const traceId of traceOrder) {
    const spans = [...(traces.get(traceId)?.values() ?? [])]
      .toSorted(
        (left, right) =>
          right.p95Ms - left.p95Ms ||
          left.name.localeCompare(right.name) ||
          left.spanId.localeCompare(right.spanId)
      )
      .slice(0, PERF_PROFILE_MAX_SPANS);
    if (spans.length === 0) continue;
    records.push({ spans, traceId });
  }
  records.sort((left, right) => {
    const total = (record: InternalReadProxyTraceRecord) =>
      record.spans.reduce((sum, span) => sum + span.p95Ms, 0);
    return total(right) - total(left) || left.traceId.localeCompare(right.traceId);
  });
  return { traces: records.slice(0, PERF_PROFILE_MAX_TRACE_RECORDS) };
}
