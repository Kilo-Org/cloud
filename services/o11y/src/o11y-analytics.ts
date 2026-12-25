import { createHash } from 'node:crypto';
import { AlertingModelIdSchema } from '@kilocode/app-shared/observability';
import type { z } from 'zod';
import type { ApiMetricsParamsSchema } from './api-metrics-routes';
import { scheduleStreamSend } from './stream-export';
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

/**
 * Serialize a tool list as JSON bounded to fit an Analytics Engine blob. Lists that
 * already fit keep their exact serialization; oversized lists keep as many entries
 * as fit, truncating individual entries to a byte budget, and remain valid JSON.
 * Callers keep the original list length for the count metric.
 */
function serializeToolList(tools: readonly string[]): string {
  const serializedEntries: string[] = [];
  let bytes = 2; // "[]"
  for (const tool of tools) {
    const separatorBytes = serializedEntries.length > 0 ? 1 : 0;
    const available = MAX_TOOL_LIST_BYTES - bytes - separatorBytes;
    if (available < 2) break;
    let serializedEntry = JSON.stringify(tool);
    let entryBytes = utf8ByteLength(serializedEntry);
    if (entryBytes > available) {
      serializedEntry = JSON.stringify(truncateToUtf8Bytes(tool, MAX_TOOL_ENTRY_BYTES));
      entryBytes = utf8ByteLength(serializedEntry);
      if (entryBytes > available) break;
    }
    serializedEntries.push(serializedEntry);
    bytes += separatorBytes + entryBytes;
  }
  return `[${serializedEntries.join(',')}]`;
}

/**
 * Write an API metrics data point to Analytics Engine for alerting queries,
 * and dual-write a structured event to a Stream for R2/Snowflake export.
 *
 * AE Schema:
 *   index1  = resolvedModel (sampling key, bounded to valid model IDs <= 96 bytes; else "unknown")
 *   blob1   = provider
 *   blob2   = resolvedModel
 *   blob3   = clientName
 *   blob4   = "1" if error (statusCode >= 400), "0" otherwise
 *   blob5   = inferenceProvider (best-effort)
 *   blob6   = "1" if userByok, "0" otherwise
 *   blob7   = SHA-256 hex digest of kiloUserId ("" when empty)
 *   blob8   = streamOutcome ("" when an older sender omits it)
 *   blob9   = organizationId ("" when omitted)
 *   blob10  = requestedModel
 *   blob11  = mode ("" when omitted)
 *   blob12  = "1" if isStreaming, "0" otherwise
 *   blob13  = "1" if isAnonymous, "0" otherwise
 *   blob14  = toolsAvailable as a bounded JSON array string
 *   blob15  = toolsUsed as a bounded JSON array string
 *   double1 = ttfbMs
 *   double2 = completeRequestMs
 *   double3 = statusCode
 *   double4 = full toolsAvailable.length (before bounding the blob)
 *   double5 = full toolsUsed.length (before bounding the blob)
 *   double6 = inputTokens (-1 when omitted)
 *   double7 = outputTokens (-1 when omitted)
 *   double8 = cacheWriteTokens (-1 when omitted)
 *   double9 = cacheHitTokens (-1 when omitted)
 *   double10 = totalTokens (-1 when omitted)
 */
export function writeApiMetricsDataPoint(
  params: ApiMetricsParams,
  clientName: string,
  env: Env,
  waitUntil: (p: Promise<unknown>) => void
): void {
  const isError = params.statusCode >= 400;
  const toolsAvailableJson = serializeToolList(params.toolsAvailable);
  const toolsUsedJson = serializeToolList(params.toolsUsed);

  env.O11Y_API_METRICS.writeDataPoint({
    indexes: [normalizeApiMetricsModelIndex(params.resolvedModel)],
    blobs: [
      params.provider,
      params.resolvedModel,
      clientName,
      isError ? '1' : '0',
      params.inferenceProvider,
      params.userByok ? '1' : '0',
      hashApiMetricsUserId(params.kiloUserId),
      params.streamOutcome ?? '',
      params.organizationId ?? '',
      params.requestedModel,
      params.mode ?? '',
      params.isStreaming ? '1' : '0',
      params.isAnonymous ? '1' : '0',
      toolsAvailableJson,
      toolsUsedJson,
    ],
    doubles: [
      params.ttfbMs,
      params.completeRequestMs,
      params.statusCode,
      params.toolsAvailable.length,
      params.toolsUsed.length,
      params.tokens?.inputTokens ?? -1,
      params.tokens?.outputTokens ?? -1,
      params.tokens?.cacheWriteTokens ?? -1,
      params.tokens?.cacheHitTokens ?? -1,
      params.tokens?.totalTokens ?? -1,
    ],
  });

  // Changing this schema? Stream schemas are immutable — run:
  //   ./pipelines/recreate-stream.sh o11y_api_metrics_stream pipelines/api-metrics-schema.json \
  //     o11y_api_metrics_pipeline o11y_api_metrics_sink
  const record: ApiMetricsStreamRecord = {
    provider: params.provider,
    resolved_model: params.resolvedModel,
    client_name: clientName,
    is_error: isError,
    inference_provider: params.inferenceProvider,
    user_byok: params.userByok,
    kilo_user_id: params.kiloUserId,
    ttfb_ms: params.ttfbMs,
    complete_request_ms: params.completeRequestMs,
    status_code: params.statusCode,
    created_at: Date.now(),
    organization_id: params.organizationId,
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
  };
  scheduleStreamSend(env.API_METRICS_STREAM, 'api_metrics', record, waitUntil);
}
