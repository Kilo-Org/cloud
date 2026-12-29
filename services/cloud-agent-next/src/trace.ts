/**
 * W3C Trace Context handling for cloud-agent-next.
 *
 * Workers auto-tracing stays disabled on this service (see wrangler.jsonc), so the Worker
 * captures the caller's trace context explicitly and carries it through outbound work. The
 * parsing and serialization rules live in the shared contracts module; this module re-exports
 * them and keeps the current request's context ambient across helper layers.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  toQueueTraceCarrier,
  type TraceContext,
} from '../../../packages/ai-gateway-secure-proxy-contracts/src/trace';
import type { CallbackQueueTraceContext } from './callbacks/types.js';

export {
  parseTraceContext,
  parseQueueTraceContext,
  toQueueTraceCarrier,
  traceHeaders,
  traceLogFields,
  parseTraceparent,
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

/** The callback-queue carrier for the ambient trace context, when one is present. */
export function currentCallbackTraceContext(): CallbackQueueTraceContext | undefined {
  return toQueueTraceCarrier(currentTraceContext()).trace_context;
}
