/**
 * W3C Trace Context propagation for the session-ingest HTTP, queue, and consumer hops.
 *
 * Workers auto-tracing stays disabled on this service (see wrangler.jsonc), so the
 * ingest routes capture the caller's trace context explicitly, carry it on the queued
 * message, and the consumer correlates its structured logs. Parsing and validation
 * rules live in the shared runtime-neutral contracts module.
 */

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
