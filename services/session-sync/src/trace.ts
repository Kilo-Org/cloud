/**
 * W3C Trace Context parsing, validation, and serialization.
 *
 * Workers auto-tracing stays disabled on this service (see wrangler.jsonc), so the Worker and
 * its Durable Object forward the caller's trace context explicitly. The parsing and validation
 * rules live in the shared runtime-neutral contracts module; this module re-exports them and
 * adds request sanitization for Worker entry and Durable Object hop boundaries.
 */

import {
  parseTraceparent,
  validateTracestate,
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
 * Drop malformed W3C trace headers from a request before it enters a handler or crosses a
 * Durable Object hop. A malformed traceparent removes both trace headers; a malformed
 * tracestate removes only itself while preserving a valid traceparent. Untraced and already
 * canonical requests are returned as-is without allocating a clone.
 */
export function sanitizeTraceRequest(request: Request): Request {
  const traceparentHeader = request.headers.get('traceparent');
  const tracestateHeader = request.headers.get('tracestate');
  if (traceparentHeader === null && tracestateHeader === null) return request;

  if (!parseTraceparent(traceparentHeader)) {
    const headers = new Headers(request.headers);
    headers.delete('traceparent');
    headers.delete('tracestate');
    return new Request(request, { headers });
  }

  if (validateTracestate(tracestateHeader) !== undefined || tracestateHeader === null) {
    return request;
  }

  const headers = new Headers(request.headers);
  headers.delete('tracestate');
  return new Request(request, { headers });
}
