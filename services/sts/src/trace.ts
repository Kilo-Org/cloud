/**
 * W3C Trace Context parsing, validation, and serialization.
 *
 * Workers auto-tracing stays disabled on this service (see wrangler.jsonc), so the Worker
 * captures the caller's trace context explicitly and outbound HTTP helpers propagate it. The
 * parsing and validation rules live in the shared runtime-neutral contracts module; this module
 * re-exports them and carries the active request's context through AsyncLocalStorage.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  parseQueueTraceContext,
  toQueueTraceCarrier,
  traceHeaders,
  type QueueTraceCarrier,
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

const traceContextStorage = new AsyncLocalStorage<TraceContext | undefined>();

/** Run `fn` with `context` as the ambient trace context of its async descendants. */
export function runWithTraceContext<T>(context: TraceContext | undefined, fn: () => T): T {
  return traceContextStorage.run(context, fn);
}

/** The ambient trace context of the current request, if any. */
export function currentTraceContext(): TraceContext | undefined {
  return traceContextStorage.getStore();
}

/** The validated W3C trace carrier passed across a Durable Object RPC boundary. */
export type RpcTraceContext = NonNullable<QueueTraceCarrier['trace_context']>;

/** The current trace context as an RPC carrier, or undefined when the request is untraced. */
export function currentRpcTraceContext(): RpcTraceContext | undefined {
  return toQueueTraceCarrier(currentTraceContext()).trace_context;
}

/** Run `fn` with the validated trace carrier's context, dropping malformed carriers. */
export function runWithRpcTraceContext<T>(carrier: unknown, fn: () => T): T {
  return runWithTraceContext(parseQueueTraceContext(carrier), fn);
}

/** Merge trace headers into a copy of `headers` without touching auth or content headers. */
export function withTraceHeaders(
  headers: Record<string, string>,
  context: TraceContext | undefined
): Record<string, string> {
  if (!context) return headers;
  return { ...headers, ...traceHeaders(context) };
}

/** Attach the active trace headers to a copy of `init`, preserving its existing headers. */
export function withTraceRequestInit(
  init: RequestInit,
  context: TraceContext | undefined
): RequestInit {
  if (!context) return init;
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(traceHeaders(context))) {
    headers.set(name, value);
  }
  return { ...init, headers };
}
