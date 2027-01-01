/**
 * W3C Trace Context propagation for session-ingest route, queue, and consumer hops.
 *
 * Workers auto-tracing stays disabled on this service (see wrangler.jsonc), so the ingest
 * routes capture the caller's trace context explicitly and carry it on the staged ingest
 * message for the queue consumer. Parsing and validation rules live in the shared
 * runtime-neutral contracts module.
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
