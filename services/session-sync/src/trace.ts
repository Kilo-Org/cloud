/**
 * W3C Trace Context parsing, validation, and serialization.
 *
 * Workers auto-tracing stays disabled on this service (see wrangler.jsonc), so the Worker and
 * its Durable Object forward the caller's trace context explicitly. The parsing and validation
 * rules live in the shared runtime-neutral contracts module; this module re-exports them and
 * adds request sanitization for Worker entry and Durable Object hop boundaries.
 */

import {
  parseQueueTraceContext,
  parseTraceparent,
  validateTracestate,
  type TraceContext as SharedTraceContext,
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

export type RpcTraceMetadata = { traceparent: string; tracestate?: string };

/** Builds the validated carrier forwarded to a Durable Object over RPC. */
export function rpcTraceMetadata(
  trace: SharedTraceContext | undefined
): RpcTraceMetadata | undefined {
  if (!trace) return undefined;
  return {
    traceparent: trace.traceparent,
    ...(trace.tracestate === undefined ? {} : { tracestate: trace.tracestate }),
  };
}

/** Revalidates an RPC carrier at the Durable Object boundary. */
export function parseRpcTraceMetadata(metadata: unknown): SharedTraceContext | undefined {
  return parseQueueTraceContext(metadata);
}

function newSpanId(parentSpanId: string): string {
  const bytes = new Uint8Array(8);
  for (;;) {
    crypto.getRandomValues(bytes);
    const spanId = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    if (spanId !== parentSpanId && spanId !== '0000000000000000') return spanId;
  }
}

function boundedRpcOutcome(result: unknown): string {
  if (result instanceof Response) return result.ok ? 'ok' : `http_${result.status}`;
  if (typeof result === 'object' && result !== null && 'ok' in result) {
    const envelope = result as { ok?: unknown; error?: unknown };
    if (envelope.ok === true) return 'ok';
    if (envelope.ok === false) {
      const error = envelope.error;
      if (typeof error === 'object' && error !== null && 'code' in error) {
        const code = (error as { code?: unknown }).code;
        if (typeof code === 'string' && /^[a-z0-9_]{1,64}$/.test(code)) return code;
      }
      return 'error';
    }
  }
  return 'ok';
}

/**
 * Emits one bounded span log for a traced Durable Object RPC invocation without changing its
 * result or failure. Untraced and malformed calls run without a fabricated span.
 */
export async function tracedRpc<T>(
  operation: string,
  rpcMetadata: unknown,
  invoke: () => Promise<T>
): Promise<T> {
  const trace = parseRpcTraceMetadata(rpcMetadata);
  if (!trace) return invoke();
  const parentSpanId = trace.traceparent.split('-')[2] ?? '';
  const spanId = newSpanId(parentSpanId);
  const started = performance.now();
  try {
    const result = await invoke();
    console.log({
      event: 'session_sync_do_rpc_span',
      operation,
      traceId: trace.traceId,
      parentSpanId,
      spanId,
      durationMs: performance.now() - started,
      outcome: boundedRpcOutcome(result),
    });
    return result;
  } catch (error) {
    console.log({
      event: 'session_sync_do_rpc_span',
      operation,
      traceId: trace.traceId,
      parentSpanId,
      spanId,
      durationMs: performance.now() - started,
      outcome: 'error',
    });
    throw error;
  }
}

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
