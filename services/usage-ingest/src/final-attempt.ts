import { parseQueuedUsage } from './queued-usage';
import { QUEUE_MAX_RETRIES } from './retry-policy';
import { extractQueueTraceContext } from './trace';

function usageIdentity(body: unknown) {
  const extracted = extractQueueTraceContext(body);
  const traceFields = extracted.trace === undefined ? {} : { trace_id: extracted.trace.traceId };
  const parsed = parseQueuedUsage(extracted.body);
  if (parsed.kind === 'llm')
    return { usage_kind: 'llm', usage_id: parsed.usage.core.id, ...traceFields };
  if (parsed.kind === 'invalid') return { usage_kind: parsed.usageKind, ...traceFields };
  if (parsed.kind === 'enkrypt_usage_batch') {
    return { usage_kind: parsed.kind, usage_id: parsed.records[0].id, ...traceFields };
  }
  return { usage_kind: parsed.kind, usage_id: parsed.record.id, ...traceFields };
}

/**
 * Cloudflare moves a message to the dead-letter queue when its delivery after the last allowed
 * retry fails, so this is the consumer's last record of it and the place its usage ID is known.
 * It is not proof the DLQ stored it; the o11y DLQ backlog alert is authoritative.
 */
export function logFinalAttemptFailure(
  message: Message<unknown>,
  queue: string,
  reason: string
): void {
  if (!(message.attempts > QUEUE_MAX_RETRIES)) return;
  console.error(
    JSON.stringify({
      level: 'error',
      event: 'usage_ingest_final_attempt_failed',
      queue,
      ...usageIdentity(message.body),
      queue_message_id: message.id,
      delivery_attempts: message.attempts,
      reason,
    })
  );
}
