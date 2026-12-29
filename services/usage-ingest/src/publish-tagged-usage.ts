import {
  type ENKRYPT_USAGE_BATCH_QUEUE_KIND,
  type EnkryptUsageBatchQueueMessage,
  type EnkryptUsageQueueMessage,
  type ExaUsageQueueMessage,
  type TaggedUsageQueueKind,
} from '@kilocode/usage-contracts';
import { logSafely, queueMetrics } from './diagnostics';
import { authorizePublish, type PublishAuthFields } from './publish-auth';
import { errorName, errorResponse, readBoundedJsonBody } from './publish-body';
import type { Env } from './publish-usage';
import { parseTraceContext, toQueueTraceCarrier, type TraceContext } from './trace';

type TaggedUsageQueueMessage =
  | EnkryptUsageQueueMessage
  | EnkryptUsageBatchQueueMessage
  | ExaUsageQueueMessage;

export type TaggedUsageIngress<Message extends TaggedUsageQueueMessage> = {
  kind: Exclude<TaggedUsageQueueKind, typeof ENKRYPT_USAGE_BATCH_QUEUE_KIND>;
  path: '/enkrypt-usage' | '/exa-usage';
  maxBytes: number;
  /** Wraps a valid bare record in its envelope, or returns the bounded rejection log fields. */
  toMessage(value: unknown): { message: Message } | { rejection: object };
};

/**
 * Sends once, always to the dedicated tagged queue. Tagged usage is never hedged, and a failed
 * send, including a missing dedicated binding, never falls back to the shared queue or a direct
 * write.
 */
async function enqueueTaggedUsage(
  env: Env,
  message: TaggedUsageQueueMessage,
  entryAtMs: number,
  auth: PublishAuthFields,
  trace: TraceContext | undefined
): Promise<Response> {
  const usageId =
    message.kind === 'enkrypt_usage_batch' ? message.record.records[0].id : message.record.id;
  const kindFields = { usage_kind: message.kind };
  const traceId = trace === undefined ? {} : { trace_id: trace.traceId };
  const beforeSendAtMs = Date.now();
  logSafely('info', () => ({
    event: 'usage_ingest_enqueue_start',
    usage_id: usageId,
    ...kindFields,
    ...traceId,
    publisher_entry_at_ms: entryAtMs,
    before_send_at_ms: beforeSendAtMs,
    ...auth,
  }));
  const sendStartedAt = performance.now();
  let response: unknown;
  try {
    const queue = env.USAGE_INGEST_ENKRYPT_QUEUE;
    const carrier = toQueueTraceCarrier(trace);
    const queuedMessage =
      carrier.trace_context === undefined ? message : { ...message, ...carrier };
    response = await queue.send(queuedMessage, { contentType: 'json' });
  } catch (error) {
    // The send may still have enqueued. The 503 lets the producer resend the same usage id,
    // which the writer for that kind deduplicates.
    logSafely('warn', () => ({
      event: 'usage_ingest_enqueue',
      usage_id: usageId,
      ...kindFields,
      ...traceId,
      outcome: 'unavailable',
      error_name: errorName(error),
      after_send_at_ms: Date.now(),
      send_duration_ms: Math.round(performance.now() - sendStartedAt),
    }));
    return errorResponse('Queue unavailable', 503);
  }
  logSafely('info', () => ({
    event: 'usage_ingest_enqueue',
    usage_id: usageId,
    ...kindFields,
    ...traceId,
    outcome: 'accepted',
    publisher_entry_at_ms: entryAtMs,
    before_send_at_ms: beforeSendAtMs,
    after_send_at_ms: Date.now(),
    send_duration_ms: Math.round(performance.now() - sendStartedAt),
    ...queueMetrics(response),
  }));
  return new Response(null, { status: 202 });
}

/**
 * Accepts one bare record of a tagged kind on the path that names it, so only this ingress builds
 * the envelope; an envelope-shaped body is rejected by the strict record schema. The publish
 * credential is checked before the body is read.
 */
export async function handlePublishTaggedUsage<Message extends TaggedUsageQueueMessage>(
  request: Request,
  env: Env,
  entryAtMs: number,
  ingress: TaggedUsageIngress<Message>,
  ctx: ExecutionContext | undefined
): Promise<Response> {
  const auth = await authorizePublish(request, env, ingress.path, ctx);
  if (auth instanceof Response) return auth;

  const trace = parseTraceContext(request.headers);

  const logRejected = (category: string, details: object = {}) =>
    logSafely('warn', () => ({
      event: 'usage_ingest_rejected',
      usage_kind: ingress.kind,
      category,
      ...details,
    }));
  const body = await readBoundedJsonBody(request, ingress.maxBytes, logRejected);
  if (!body.ok) return body.response;
  const parsed = ingress.toMessage(body.value);
  if ('rejection' in parsed) {
    logRejected('schema_failure', parsed.rejection);
    return errorResponse('Invalid usage payload', 400);
  }

  return enqueueTaggedUsage(env, parsed.message, entryAtMs, auth, trace);
}
