/**
 * W3C Trace Context propagation for the usage-ingest queue and writer hops.
 *
 * Workers auto-tracing stays disabled on this service (see wrangler.jsonc), so the
 * publisher captures the caller's trace context explicitly, carries it on the queued
 * LLM message, and the consumer forwards it to the writer. The parsing and validation
 * rules live in the shared runtime-neutral contracts module.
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
 * Validate and strip an own top-level `trace_context` property from a queued message before
 * strict schema parsing. Any other unknown key stays in place so strict schemas still reject it.
 *
 * Tagged envelopes are included: consumers must tolerate `trace_context` on them before
 * publishers can start adding it, because older consumers leave tagged envelopes untouched and
 * their strict schema rejects the extra key.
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
