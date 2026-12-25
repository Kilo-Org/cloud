import { KNOWN_SESSION_PLATFORMS } from './session-metrics-schema';
import type { SessionMetricsParams } from './session-metrics-schema';
import { scheduleStreamSend } from './stream-export';
import type { SessionMetricsStreamRecord } from './stream-schemas';

const KNOWN_SESSION_PLATFORM_SET: ReadonlySet<string> = new Set(KNOWN_SESSION_PLATFORMS);
const UNKNOWN_PLATFORM_INDEX = 'unknown';

/**
 * Bound the Analytics Engine sampling index to the canonical platform allowlist.
 * Unrecognized client-supplied platforms collapse to a single `unknown` index while the
 * raw value is preserved in blob2 and the exported stream.
 */
export function normalizeSessionMetricsPlatformIndex(platform: string): string {
  if (KNOWN_SESSION_PLATFORM_SET.has(platform)) {
    return platform;
  }
  const normalized = platform.trim().toLowerCase();
  return KNOWN_SESSION_PLATFORM_SET.has(normalized) ? normalized : UNKNOWN_PLATFORM_INDEX;
}

/**
 * Write a session metrics data point to Analytics Engine,
 * and dual-write a structured event to a Stream for R2/Snowflake export.
 *
 * The Analytics Engine write is synchronous and happens first. The stream send is scheduled
 * in the invocation context and never awaited: a slow or stalled Pipelines stream must not
 * become this caller's latency or error. A stalled export can therefore cancel its row.
 *
 * AE Schema:
 *   index1  = platform (for per-platform querying)
 *   blob1   = terminationReason
 *   blob2   = platform
 *   blob3   = organizationId (or empty string)
 *   blob4   = kiloUserId
 *   blob5   = model (or empty string)
 *   double1 = sessionDurationMs
 *   double2 = timeToFirstResponseMs (-1 if N/A)
 *   double3 = totalTurns
 *   double4 = totalSteps
 *   double5 = totalErrors
 *   double6 = total tokens (sum of all token fields)
 *   double7 = totalCost
 *   double8 = compactionCount
 *   double9 = stuckToolCallCount
 *   double10 = autoCompactionCount
 *   double11 = ingestVersion
 *   double12 = metricsBounded (1 when the counted figures cover only the newest part of the
 *              session, 0 otherwise; totalCost stays exact in both cases)
 */
export function writeSessionMetricsDataPoint(
  params: SessionMetricsParams,
  env: Env,
  waitUntil: (promise: Promise<unknown>) => void
): void {
  const totalTokensSum =
    params.totalTokens.input +
    params.totalTokens.output +
    params.totalTokens.reasoning +
    params.totalTokens.cacheRead +
    params.totalTokens.cacheWrite;

  env.O11Y_SESSION_METRICS.writeDataPoint({
    indexes: [normalizeSessionMetricsPlatformIndex(params.platform)],
    blobs: [
      params.terminationReason,
      params.platform,
      params.organizationId,
      params.kiloUserId,
      params.model,
    ],
    doubles: [
      params.sessionDurationMs,
      params.timeToFirstResponseMs ?? -1,
      params.totalTurns,
      params.totalSteps,
      params.totalErrors,
      totalTokensSum,
      params.totalCost,
      params.compactionCount,
      params.stuckToolCallCount,
      params.autoCompactionCount,
      params.ingestVersion,
      params.metricsBounded ? 1 : 0,
    ],
  });

  // Changing this schema? Stream schemas are immutable — run:
  //   ./pipelines/recreate-stream.sh o11y_session_metrics_stream pipelines/session-metrics-schema.json \
  //     o11y_session_metrics_pipeline o11y_session_metrics_sink
  const record: SessionMetricsStreamRecord = {
    platform: params.platform,
    termination_reason: params.terminationReason,
    organization_id: params.organizationId,
    // Never export user identifiers to the append-only R2/warehouse sink.
    kilo_user_id: '',
    model: params.model,
    session_duration_ms: params.sessionDurationMs,
    time_to_first_response_ms: params.timeToFirstResponseMs ?? -1,
    total_turns: params.totalTurns,
    total_steps: params.totalSteps,
    total_errors: params.totalErrors,
    total_tokens: totalTokensSum,
    total_cost: params.totalCost,
    compaction_count: params.compactionCount,
    stuck_tool_call_count: params.stuckToolCallCount,
    auto_compaction_count: params.autoCompactionCount,
    ingest_version: params.ingestVersion,
    created_at: Date.now(),
  };
  scheduleStreamSend(env.SESSION_METRICS_STREAM, 'session_metrics', record, waitUntil);
}
