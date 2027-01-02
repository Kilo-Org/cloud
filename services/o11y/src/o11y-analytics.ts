import { createHash } from 'node:crypto';
import {
  AlertingModelIdSchema,
  API_METRICS_BLOB_FIELDS,
  API_METRICS_DOUBLE_FIELDS,
  API_METRICS_MAX_BATCH_BYTES,
  API_METRICS_MAX_BATCH_RECORDS,
  type ApiMetricsBlobField,
  type ApiMetricsDoubleField,
} from '@kilocode/app-shared/observability';
import type { z } from 'zod';
import type { ApiMetricsParamsSchema } from './api-metrics-routes';
import { scheduleStreamSendBatch } from './stream-export';
import type { ApiMetricsStreamRecord } from './stream-schemas';

type ApiMetricsParams = z.infer<typeof ApiMetricsParamsSchema>;

/**
 * Analytics Engine caps each blob at 5,120 bytes. Tool lists come from the client
 * and are rebuilt from request history, so they are unbounded in practice; keep the
 * serialized JSON comfortably within the cap while preserving full counts.
 */
const MAX_TOOL_LIST_BYTES = 4_096;
const MAX_TOOL_ENTRY_BYTES = 256;

/** Cloudflare Analytics Engine sampling indexes are capped at 96 bytes. */
const MAX_MODEL_INDEX_BYTES = 96;
const UNKNOWN_MODEL_INDEX = 'unknown';

/**
 * Hash the user identifier deterministically before storing it in Analytics Engine.
 * Preserves `count(DISTINCT blob7)` for alerting queries without retaining raw IDs.
 * Empty values stay empty instead of collapsing to the digest of an empty string.
 */
function hashApiMetricsUserId(kiloUserId: string): string {
  if (kiloUserId === '') return '';
  return createHash('sha256').update(kiloUserId).digest('hex');
}

/**
 * Bound the Analytics Engine model sampling index to valid model identifiers within
 * the 96-byte index limit. Invalid or oversized values collapse to a single `unknown`
 * index; the exported stream keeps the raw value.
 */
function normalizeApiMetricsModelIndex(resolvedModel: string): string {
  const parsed = AlertingModelIdSchema.safeParse(resolvedModel);
  if (!parsed.success) return UNKNOWN_MODEL_INDEX;
  if (utf8ByteLength(parsed.data) > MAX_MODEL_INDEX_BYTES) return UNKNOWN_MODEL_INDEX;
  return parsed.data;
}

/**
 * Bound organization presence to a two-value label so raw organization IDs are never
 * exported to Analytics Engine or the append-only stream.
 */
function normalizeApiMetricsOrganizationScope(organizationId: string | undefined): string {
  return organizationId !== undefined && organizationId.trim().length > 0 ? 'organization' : '';
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function truncateToUtf8Bytes(value: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  while (end < value.length) {
    const code = value.charCodeAt(end);
    let charBytes: number;
    let charLength = 1;
    if (code < 0x80) {
      charBytes = 1;
    } else if (code < 0x800) {
      charBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && end + 1 < value.length) {
      const next = value.charCodeAt(end + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        charBytes = 4;
        charLength = 2;
      } else {
        charBytes = 3;
      }
    } else {
      charBytes = 3;
    }
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    end += charLength;
  }
  return value.slice(0, end);
}

function countJsonReescapeExtraBytes(serialized: string): number {
  let extra = 0;
  for (let i = 0; i < serialized.length; i++) {
    const code = serialized.charCodeAt(i);
    if (code === 0x22 || code === 0x5c) extra += 1;
  }
  return extra;
}

/**
 * Serialize a tool list as JSON bounded to fit an Analytics Engine blob. Lists that
 * already fit keep their exact serialization; oversized lists keep as many entries
 * as fit, truncating individual entries to a byte budget, and remain valid JSON.
 * Callers keep the original list length for the count metric. `encodedBytes` is the
 * UTF-8 byte length of the field once the list string is itself JSON-encoded as part
 * of an exported record, so batch sizing never has to re-stringify the record.
 */
function serializeToolList(tools: readonly string[]): { json: string; encodedBytes: number } {
  const serializedEntries: string[] = [];
  let bytes = 2; // "[]"
  let encodedBytes = 4; // JSON-encoded "[]"
  for (const tool of tools) {
    const separatorBytes = serializedEntries.length > 0 ? 1 : 0;
    const available = MAX_TOOL_LIST_BYTES - bytes - separatorBytes;
    if (available < 2) break;
    let rawValue = tool;
    let serializedEntry = JSON.stringify(rawValue);
    let entryBytes = utf8ByteLength(serializedEntry);
    if (entryBytes > available) {
      rawValue = truncateToUtf8Bytes(tool, MAX_TOOL_ENTRY_BYTES);
      serializedEntry = JSON.stringify(rawValue);
      entryBytes = utf8ByteLength(serializedEntry);
      if (entryBytes > available) break;
    }
    serializedEntries.push(serializedEntry);
    bytes += separatorBytes + entryBytes;
    encodedBytes += separatorBytes;
    const rawLength = rawValue.length;
    if (serializedEntry.length === rawLength + 2) {
      // Only the two JSON string quotes need re-escaping in the outer record.
      encodedBytes += entryBytes + 2;
    } else {
      encodedBytes += entryBytes + countJsonReescapeExtraBytes(serializedEntry);
    }
  }
  return { json: `[${serializedEntries.join(',')}]`, encodedBytes };
}

function jsonStringContentBytes(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (code < 0x20) {
      if (code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) {
        bytes += 2;
      } else {
        bytes += 6;
      }
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i += 1;
          continue;
        }
      }
      bytes += 6; // JSON.stringify escapes lone surrogates as \uXXXX
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function jsonStringBytes(value: string): number {
  return jsonStringContentBytes(value) + 2;
}

function jsonNumberBytes(value: number): number {
  return Number.isFinite(value) ? String(value).length : 4; // non-finite serializes as null
}

/** Match Buffer.byteLength(JSON.stringify(record), 'utf8') without serializing the record. */
function apiMetricsRecordJsonByteLength(
  record: ApiMetricsStreamRecord,
  toolsAvailableEncodedBytes: number,
  toolsUsedEncodedBytes: number
): number {
  let bytes = 2; // "{}"
  let fieldCount = 0;
  const add = (name: string, valueBytes: number) => {
    bytes += (fieldCount > 0 ? 1 : 0) + name.length + 3 + valueBytes;
    fieldCount += 1;
  };
  const addString = (name: string, value: string | undefined) => {
    if (value !== undefined) add(name, jsonStringBytes(value));
  };
  const addBoolean = (name: string, value: boolean | undefined) => {
    if (value !== undefined) add(name, value ? 4 : 5);
  };
  const addNumber = (name: string, value: number | undefined) => {
    if (value !== undefined) add(name, jsonNumberBytes(value));
  };

  add('provider', jsonStringBytes(record.provider));
  add('resolved_model', jsonStringBytes(record.resolved_model));
  add('client_name', jsonStringBytes(record.client_name));
  addBoolean('is_error', record.is_error);
  addString('inference_provider', record.inference_provider);
  addBoolean('user_byok', record.user_byok);
  add('kilo_user_id', jsonStringBytes(record.kilo_user_id));
  addNumber('ttfb_ms', record.ttfb_ms);
  addNumber('complete_request_ms', record.complete_request_ms);
  addNumber('status_code', record.status_code);
  addNumber('created_at', record.created_at);
  addString('organization_id', record.organization_id);
  addString('requested_model', record.requested_model);
  addString('mode', record.mode);
  addBoolean('is_streaming', record.is_streaming);
  addBoolean('is_anonymous', record.is_anonymous);
  addString('stream_outcome', record.stream_outcome);
  if (record.tools_available !== undefined) add('tools_available', toolsAvailableEncodedBytes);
  if (record.tools_used !== undefined) add('tools_used', toolsUsedEncodedBytes);
  addNumber('tools_available_count', record.tools_available_count);
  addNumber('tools_used_count', record.tools_used_count);
  addNumber('input_tokens', record.input_tokens);
  addNumber('output_tokens', record.output_tokens);
  addNumber('cache_write_tokens', record.cache_write_tokens);
  addNumber('cache_hit_tokens', record.cache_hit_tokens);
  addNumber('total_tokens', record.total_tokens);
  return bytes;
}

interface BuiltApiMetricsEntry {
  record: ApiMetricsStreamRecord;
  toolsAvailableEncodedBytes: number;
  toolsUsedEncodedBytes: number;
}

function buildApiMetricsEntry(
  params: ApiMetricsParams,
  clientName: string,
  env: Env
): BuiltApiMetricsEntry {
  const isError = params.statusCode >= 400;
  const toolsAvailable = serializeToolList(params.toolsAvailable);
  const toolsUsed = serializeToolList(params.toolsUsed);
  const toolsAvailableJson = toolsAvailable.json;
  const toolsUsedJson = toolsUsed.json;

  const blobValues: Record<ApiMetricsBlobField, string> = {
    provider: params.provider,
    resolvedModel: params.resolvedModel,
    clientName,
    isError: isError ? '1' : '0',
    inferenceProvider: params.inferenceProvider,
    userByok: params.userByok ? '1' : '0',
    kiloUserId: hashApiMetricsUserId(params.kiloUserId),
    streamOutcome: params.streamOutcome ?? '',
    organizationId: normalizeApiMetricsOrganizationScope(params.organizationId),
    requestedModel: params.requestedModel,
    mode: params.mode ?? '',
    isStreaming: params.isStreaming ? '1' : '0',
    isAnonymous: params.isAnonymous ? '1' : '0',
    toolsAvailable: toolsAvailableJson,
    toolsUsed: toolsUsedJson,
  };
  const doubleValues: Record<ApiMetricsDoubleField, number> = {
    ttfbMs: params.ttfbMs,
    completeRequestMs: params.completeRequestMs,
    statusCode: params.statusCode,
    toolsAvailableCount: params.toolsAvailable.length,
    toolsUsedCount: params.toolsUsed.length,
    inputTokens: params.tokens?.inputTokens ?? -1,
    outputTokens: params.tokens?.outputTokens ?? -1,
    cacheWriteTokens: params.tokens?.cacheWriteTokens ?? -1,
    cacheHitTokens: params.tokens?.cacheHitTokens ?? -1,
    totalTokens: params.tokens?.totalTokens ?? -1,
  };

  env.O11Y_API_METRICS.writeDataPoint({
    indexes: [normalizeApiMetricsModelIndex(params.resolvedModel)],
    blobs: API_METRICS_BLOB_FIELDS.map(([field]) => blobValues[field]),
    doubles: API_METRICS_DOUBLE_FIELDS.map(([field]) => doubleValues[field]),
  });

  // Changing this schema? Stream schemas are immutable — run:
  //   ./pipelines/recreate-stream.sh o11y_api_metrics_stream \
  //     o11y_api_metrics_pipeline o11y_api_metrics_sink
  return {
    record: {
      provider: params.provider,
      resolved_model: params.resolvedModel,
      client_name: clientName,
      is_error: isError,
      inference_provider: params.inferenceProvider,
      user_byok: params.userByok,
      kilo_user_id: '',
      ttfb_ms: params.ttfbMs,
      complete_request_ms: params.completeRequestMs,
      status_code: params.statusCode,
      created_at: Date.now(),
      organization_id: undefined,
      requested_model: params.requestedModel,
      mode: params.mode,
      is_streaming: params.isStreaming,
      is_anonymous: params.isAnonymous,
      stream_outcome: params.streamOutcome,
      tools_available: toolsAvailableJson,
      tools_used: toolsUsedJson,
      tools_available_count: params.toolsAvailable.length,
      tools_used_count: params.toolsUsed.length,
      input_tokens: params.tokens?.inputTokens,
      output_tokens: params.tokens?.outputTokens,
      cache_write_tokens: params.tokens?.cacheWriteTokens,
      cache_hit_tokens: params.tokens?.cacheHitTokens,
      total_tokens: params.tokens?.totalTokens,
    },
    toolsAvailableEncodedBytes: toolsAvailable.encodedBytes,
    toolsUsedEncodedBytes: toolsUsed.encodedBytes,
  };
}

/**
 * Split outgoing records so each Pipelines send stays within the record-count and serialized
 * UTF-8 byte limits, measured on the actual exported records rather than the request payload.
 */
interface MeasuredApiMetricsRecord {
  record: ApiMetricsStreamRecord;
  bytes: number;
}

function splitApiMetricsRecords(
  records: readonly MeasuredApiMetricsRecord[]
): ApiMetricsStreamRecord[][] {
  const batches: ApiMetricsStreamRecord[][] = [];
  let current: ApiMetricsStreamRecord[] = [];
  let currentBytes = 2; // "[]"
  const flush = () => {
    if (current.length === 0) return;
    batches.push(current);
    current = [];
    currentBytes = 2;
  };

  for (const entry of records) {
    const record = entry.record;
    const recordBytes = entry.bytes;
    if (recordBytes > API_METRICS_MAX_BATCH_BYTES) {
      flush();
      batches.push([record]);
      continue;
    }
    if (
      current.length >= API_METRICS_MAX_BATCH_RECORDS ||
      (current.length > 0 && currentBytes + 1 + recordBytes > API_METRICS_MAX_BATCH_BYTES)
    ) {
      flush();
    }
    currentBytes += recordBytes + (current.length > 0 ? 1 : 0);
    current.push(record);
  }
  flush();
  return batches;
}

/**
 * Write API metrics data points to Analytics Engine for alerting queries, and dual-write one
 * structured record per metric to a Stream for R2/Snowflake export. Outgoing records are grouped
 * into bounded Pipelines sends; every send remains owned by the receiving invocation's
 * `waitUntil`.
 *
 * AE Schema: field order and `blobN`/`doubleN` columns live in
 * `API_METRICS_BLOB_FIELDS` / `API_METRICS_DOUBLE_FIELDS`
 * (`packages/app-shared/src/observability/api-metrics.ts`).
 */
export function writeApiMetricsDataPoints(
  paramsList: readonly ApiMetricsParams[],
  clientName: string,
  env: Env,
  waitUntil: (p: Promise<unknown>) => void
): void {
  if (paramsList.length === 0) return;
  if (paramsList.length === 1) {
    const { record } = buildApiMetricsEntry(paramsList[0], clientName, env);
    scheduleStreamSendBatch(env.API_METRICS_STREAM, 'api_metrics', [record], waitUntil);
    return;
  }
  const measuredRecords: MeasuredApiMetricsRecord[] = [];
  for (const params of paramsList) {
    const built = buildApiMetricsEntry(params, clientName, env);
    measuredRecords.push({
      record: built.record,
      bytes: apiMetricsRecordJsonByteLength(
        built.record,
        built.toolsAvailableEncodedBytes,
        built.toolsUsedEncodedBytes
      ),
    });
  }
  for (const batch of splitApiMetricsRecords(measuredRecords)) {
    scheduleStreamSendBatch(env.API_METRICS_STREAM, 'api_metrics', batch, waitUntil);
  }
}

/** Write one API metrics data point through the singleton path. */
export function writeApiMetricsDataPoint(
  params: ApiMetricsParams,
  clientName: string,
  env: Env,
  waitUntil: (p: Promise<unknown>) => void
): void {
  writeApiMetricsDataPoints([params], clientName, env, waitUntil);
}
