/**
 * W3C Trace Context parsing, validation, and serialization.
 *
 * Workers auto-tracing stays disabled on this service (see wrangler.jsonc), so the Worker and
 * its Durable Object forward the caller's trace context explicitly. The parsing and validation
 * rules live in the shared runtime-neutral contracts module; this module re-exports them and
 * adds sanitization for trace context carried across RPC hops.
 */

import {
  parseTraceparent,
  validateTracestate,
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

/**
 * Re-validate a trace context received over RPC or another JS hop. A malformed
 * `traceparent` drops the whole context; a malformed `tracestate` drops only itself.
 */
export function sanitizeTraceContext(raw: unknown): TraceContext | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const carrier = raw as Record<string, unknown>;
  const traceparent = parseTraceparent(
    typeof carrier['traceparent'] === 'string' ? carrier['traceparent'] : null
  );
  if (!traceparent) return undefined;
  const tracestate = validateTracestate(
    typeof carrier['tracestate'] === 'string' ? carrier['tracestate'] : null
  );
  return {
    traceparent: traceparent.traceparent,
    ...(tracestate === undefined ? {} : { tracestate }),
    traceId: traceparent.traceId,
  };
}
