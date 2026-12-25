/**
 * W3C Trace Context propagation for the usage-ingest queue and writer hops.
 *
 * Workers auto-tracing stays disabled on this service (see wrangler.jsonc), so the
 * publisher captures the caller's trace context explicitly, carries it on the queued
 * LLM message, and the consumer forwards it to the writer. The parsing and validation
 * rules live in the shared runtime-neutral contracts module.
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

/** The validated trace carrier attached to a queued LLM usage message. */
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

function parseCarrierTrace(raw: unknown): TraceContext | undefined {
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

/**
 * Validate and strip `trace_context` from an untagged queued LLM message before schema
 * parsing. Tagged queue envelopes are left untouched because their schemas are strict and
 * older consumers would reject an added key.
 */
export function extractQueueTraceContext(body: unknown): {
  body: unknown;
  trace: TraceContext | undefined;
} {
  if (
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body) ||
    Object.hasOwn(body, 'kind') ||
    !Object.hasOwn(body, 'trace_context')
  ) {
    return { body, trace: undefined };
  }
  const { trace_context: rawCarrier, ...rest } = body as Record<string, unknown>;
  return { body: rest, trace: parseCarrierTrace(rawCarrier) };
}
