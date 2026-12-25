/**
 * W3C Trace Context propagation for the gmail-push route, queue, and service-binding hops.
 *
 * Workers auto-tracing stays disabled on this service (see wrangler.jsonc), so the push
 * route captures the caller's trace context explicitly, carries it on the queued message,
 * and the consumer forwards it to KILOCLAW and the tenant controller. Parsing and
 * validation rules live in the shared runtime-neutral contracts module.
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

/** The validated trace carrier attached to a queued gmail-push message. */
export type QueueTraceCarrier = {
  trace_context?: { traceparent: string; tracestate?: string };
};

/** Queue fields carrying a validated trace context, or an empty object when untraced. */
export function toQueueTraceCarrier(context: TraceContext | undefined): QueueTraceCarrier {
  if (!context) return {};
  return {
    trace_context: {
      traceparent: context.traceparent,
      ...(context.tracestate === undefined ? {} : { tracestate: context.tracestate }),
    },
  };
}

/** Validate a queued `trace_context` carrier into a trace context, or undefined. */
export function parseQueueTraceContext(raw: unknown): TraceContext | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const carrier = raw as Record<string, unknown>;
  const traceparent = parseTraceparent(
    typeof carrier.traceparent === 'string' ? carrier.traceparent : null
  );
  if (!traceparent) return undefined;
  const tracestate = validateTracestate(
    typeof carrier.tracestate === 'string' ? carrier.tracestate : null
  );
  return {
    traceparent: traceparent.traceparent,
    ...(tracestate === undefined ? {} : { tracestate }),
    traceId: traceparent.traceId,
  };
}
