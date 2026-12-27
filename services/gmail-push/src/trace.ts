/**
 * W3C Trace Context propagation for the gmail-push route, queue, and service-binding hops.
 *
 * Workers auto-tracing stays disabled on this service (see wrangler.jsonc), so the push
 * route captures the caller's trace context explicitly, carries it on the queued message,
 * and the consumer forwards it to KILOCLAW and the tenant controller. Parsing and
 * validation rules live in the shared runtime-neutral contracts module.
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
