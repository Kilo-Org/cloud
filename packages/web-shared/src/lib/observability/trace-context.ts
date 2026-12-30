/**
 * W3C Trace Context parsing, validation, serialization, and the active request's
 * context through AsyncLocalStorage.
 *
 * The parsing and validation rules live in the shared runtime-neutral contracts
 * module; this module re-exports them for server code in web-shared.
 */

import 'server-only';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { TraceContext } from '@kilocode/ai-gateway-secure-proxy-contracts';

export {
  parseQueueTraceContext,
  parseTraceContext,
  parseTraceparent,
  toQueueTraceCarrier,
  traceHeaders,
  traceLogFields,
  validateTracestate,
  type QueueTraceCarrier,
  type TraceContext,
  type TraceContextHeaders,
} from '@kilocode/ai-gateway-secure-proxy-contracts';

const traceContextStorage = new AsyncLocalStorage<TraceContext | undefined>();

/** Run `fn` with `context` as the ambient trace context of its async descendants. */
export function runWithTraceContext<T>(context: TraceContext | undefined, fn: () => T): T {
  return traceContextStorage.run(context, fn);
}

/** The ambient trace context of the current request, if any. */
export function currentTraceContext(): TraceContext | undefined {
  return traceContextStorage.getStore();
}
