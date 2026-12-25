import type { z } from 'zod';
import type { ApiMetricsParamsSchema } from './api-metrics-routes';
import { scheduleStreamSend } from './stream-export';
import type { ApiMetricsStreamRecord } from './stream-schemas';

type ApiMetricsParams = z.infer<typeof ApiMetricsParamsSchema>;

/**
 * Write an API metrics data point to Analytics Engine for alerting queries,
 * and dual-write a structured event to a Stream for R2/Snowflake export.
 *
 * AE Schema:
 *   index1  = resolvedModel (sampling key — ensures equitable sampling per model)
 *   blob1   = provider
 *   blob2   = resolvedModel
 *   blob3   = clientName
 *   blob4   = "1" if error (statusCode >= 400), "0" otherwise
 *   blob5   = inferenceProvider (best-effort)
 *   blob6   = "1" if userByok, "0" otherwise
 *   blob7   = kiloUserId
 *   blob8   = streamOutcome ("" when an older sender omits it)
 *   blob9   = organizationId ("" when omitted)
 *   blob10  = requestedModel
 *   blob11  = mode ("" when omitted)
 *   blob12  = "1" if isStreaming, "0" otherwise
 *   blob13  = "1" if isAnonymous, "0" otherwise
 *   blob14  = toolsAvailable as a JSON array string
 *   blob15  = toolsUsed as a JSON array string
 *   double1 = ttfbMs
 *   double2 = completeRequestMs
 *   double3 = statusCode
 *   double4 = toolsAvailable.length
 *   double5 = toolsUsed.length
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

  env.O11Y_API_METRICS.writeDataPoint({
    indexes: [params.resolvedModel],
    blobs: [
      params.provider,
      params.resolvedModel,
      clientName,
      isError ? '1' : '0',
      params.inferenceProvider,
      params.userByok ? '1' : '0',
      params.kiloUserId,
      params.streamOutcome ?? '',
      params.organizationId ?? '',
      params.requestedModel,
      params.mode ?? '',
      params.isStreaming ? '1' : '0',
      params.isAnonymous ? '1' : '0',
      JSON.stringify(params.toolsAvailable),
      JSON.stringify(params.toolsUsed),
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
    tools_available: JSON.stringify(params.toolsAvailable),
    tools_used: JSON.stringify(params.toolsUsed),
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
