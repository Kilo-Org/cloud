/**
 * W3C Trace Context parsing, validation, and serialization.
 *
 * Workers auto-tracing stays disabled on this service (see wrangler.jsonc), so the Worker and
 * its Durable Object forward the caller's trace context explicitly. The parsing and validation
 * rules live in the shared runtime-neutral contracts module; this module re-exports them and
 * adds the worker-local header merging helper.
 */

import {
  traceHeaders,
  type TraceContext,
} from '../../../packages/ai-gateway-secure-proxy-contracts/src/trace';

export {
  parseTraceContext,
  parseTraceparent,
  traceHeaders,
  traceLogFields,
  validateTracestate,
} from '../../../packages/ai-gateway-secure-proxy-contracts/src/trace';
export type {
  TraceContext,
  TraceContextHeaders,
} from '../../../packages/ai-gateway-secure-proxy-contracts/src/trace';

/** Merge trace headers into a copy of `headers` without touching auth or content headers. */
export function withTraceHeaders(
  headers: Record<string, string>,
  context: TraceContext | undefined
): Record<string, string> {
  if (!context) return headers;
  return { ...headers, ...traceHeaders(context) };
}
