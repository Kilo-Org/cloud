/**
 * W3C Trace Context propagation for security-sync HTTP, queue, and GitHub fetch hops.
 *
 * Workers auto-tracing stays disabled on this service (see wrangler.jsonc), so the
 * manual command routes capture the caller's trace context explicitly, carry it on the
 * queued message, and the consumer forwards it to outbound GitHub fetches. Parsing and
 * validation rules live in the shared runtime-neutral contracts module.
 */

import {
  parseQueueTraceContext,
  type TraceContext,
} from '../../../packages/ai-gateway-secure-proxy-contracts/src/trace';

export {
  parseQueueTraceContext,
  parseTraceContext,
  parseTraceparent,
  toQueueTraceCarrier,
  traceHeaders,
  traceLogFields,
  validateTracestate,
} from '../../../packages/ai-gateway-secure-proxy-contracts/src/trace';
export type {
  QueueTraceCarrier,
  TraceContext,
  TraceContextHeaders,
} from '../../../packages/ai-gateway-secure-proxy-contracts/src/trace';

/**
 * Validate and strip `trace_context` from a queued message before schema parsing.
 * Malformed carriers are dropped without rejecting the message.
 */
export function extractQueueTraceContext(body: unknown): {
  body: unknown;
  trace: TraceContext | undefined;
} {
  if (
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body) ||
    !Object.hasOwn(body, 'trace_context')
  ) {
    return { body, trace: undefined };
  }
  const { trace_context: rawCarrier, ...rest } = body as Record<string, unknown>;
  return { body: rest, trace: parseQueueTraceContext(rawCarrier) };
}
