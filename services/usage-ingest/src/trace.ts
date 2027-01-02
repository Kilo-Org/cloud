/**
 * W3C Trace Context propagation for the usage-ingest queue and writer hops.
 *
 * Workers auto-tracing stays disabled on this service (see wrangler.jsonc), so the
 * publisher captures the caller's trace context explicitly, carries it on the queued
 * LLM message, and the consumer forwards it to the writer. The parsing and validation
 * rules live in the shared runtime-neutral contracts module.
 */

export {
  extractQueueTraceContext,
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
