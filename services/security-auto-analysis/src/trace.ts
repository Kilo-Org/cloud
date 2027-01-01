/**
 * W3C Trace Context propagation for manual analysis ingress, queue, and downstream hops.
 *
 * Workers auto-tracing stays disabled on this service (see wrangler.jsonc), so the
 * manual-analysis route captures the caller's trace context explicitly, carries it on the
 * queued command, and the consumer forwards it to CLOUD_AGENT_NEXT and the model gateway.
 * Parsing and validation rules live in the shared runtime-neutral contracts module.
 */

import {
  extractQueueTraceContext as extractSharedQueueTraceContext,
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
 * Validate and strip `trace_context` from an untagged queued manual-analysis command before
 * schema parsing, so Zod's object stripping does not discard the trace carrier. Tagged queue
 * envelopes are left untouched because their schemas are strict and older consumers would
 * reject an added key.
 */
export function extractQueueTraceContext(body: unknown): {
  body: unknown;
  trace: TraceContext | undefined;
} {
  return extractSharedQueueTraceContext(body, { skipTagged: true });
}
