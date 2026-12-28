/**
 * W3C Trace Context parsing, validation, and serialization.
 *
 * Workers auto-tracing stays disabled on this service (see wrangler.jsonc), so the Worker
 * captures the caller's trace context explicitly and carries it across the Durable Object RPC
 * boundary to outbound web requests. The parsing and validation rules live in the shared
 * runtime-neutral contracts module; this module re-exports them and carries the active request's
 * context through AsyncLocalStorage.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { TraceContext } from '../../../packages/ai-gateway-secure-proxy-contracts/src/trace';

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

const traceContextStorage = new AsyncLocalStorage<TraceContext | undefined>();

/** Run `fn` with `context` as the ambient trace context of its async descendants. */
export function runWithTraceContext<T>(context: TraceContext | undefined, fn: () => T): T {
  return traceContextStorage.run(context, fn);
}

/** The ambient trace context of the current request, if any. */
export function currentTraceContext(): TraceContext | undefined {
  return traceContextStorage.getStore();
}
