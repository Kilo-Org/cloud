/**
 * W3C Trace Context parsing, validation, and serialization.
 *
 * Workers auto-tracing stays disabled on this service (see wrangler.jsonc), so the Worker and
 * its Durable Object forward the caller's trace context explicitly. Only valid, bounded values
 * are propagated: a malformed traceparent drops the whole context, while a malformed tracestate
 * is dropped without discarding a valid traceparent.
 */

export interface TraceContext {
  /** Validated, canonical W3C `traceparent` header value. */
  traceparent: string;
  /** Validated W3C `tracestate` header value, when present and valid. */
  tracestate?: string;
  /** 32-hex trace id extracted from `traceparent` for structured log correlation. */
  traceId: string;
}

export interface TraceContextHeaders {
  get(name: string): string | null;
}

const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE_ID = '0'.repeat(32);
const ZERO_PARENT_ID = '0'.repeat(16);
const INVALID_VERSION = 'ff';
const MAX_TRACESTATE_BYTES = 512;
const PRINTABLE_ASCII_MIN = 0x20;
const PRINTABLE_ASCII_MAX = 0x7e;

/**
 * Validate a `traceparent` header. Returns the canonical value and its trace id, or undefined
 * when the header is absent or does not satisfy the W3C format.
 */
export function parseTraceparent(
  value: string | null | undefined
): { traceparent: string; traceId: string } | undefined {
  if (typeof value !== 'string') return undefined;
  const match = TRACEPARENT_PATTERN.exec(value);
  if (!match) return undefined;

  const [, version, traceId, parentId] = match;
  if (version === INVALID_VERSION) return undefined;
  if (traceId === ZERO_TRACE_ID) return undefined;
  if (parentId === ZERO_PARENT_ID) return undefined;

  return { traceparent: value, traceId };
}

/**
 * Validate a `tracestate` header: bounded length, printable ASCII only (no CR/LF, no control
 * characters). Returns the value when valid, otherwise undefined.
 */
export function validateTracestate(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  // Headers are ASCII, so the character count is the byte length.
  if (value.length === 0 || value.length > MAX_TRACESTATE_BYTES) return undefined;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < PRINTABLE_ASCII_MIN || code > PRINTABLE_ASCII_MAX) return undefined;
  }
  return value;
}

/**
 * Extract and validate W3C trace context from request headers.
 * A malformed traceparent drops the entire context; a malformed tracestate only drops itself.
 */
export function parseTraceContext(headers: TraceContextHeaders): TraceContext | undefined {
  const traceparent = parseTraceparent(headers.get('traceparent'));
  if (!traceparent) return undefined;

  const tracestate = validateTracestate(headers.get('tracestate'));
  return {
    traceparent: traceparent.traceparent,
    ...(tracestate === undefined ? {} : { tracestate }),
    traceId: traceparent.traceId,
  };
}

/** Headers to attach to outbound requests for a validated trace context. */
export function traceHeaders(context: TraceContext): Record<string, string> {
  return {
    traceparent: context.traceparent,
    ...(context.tracestate === undefined ? {} : { tracestate: context.tracestate }),
  };
}

/** Merge trace headers into a copy of `headers` without touching auth or content headers. */
export function withTraceHeaders(
  headers: Record<string, string>,
  context: TraceContext | undefined
): Record<string, string> {
  if (!context) return headers;
  return { ...headers, ...traceHeaders(context) };
}

/** Structured log fields correlating an entry with the trace id when one is present. */
export function traceLogFields(context: TraceContext | undefined): { traceId?: string } {
  return context ? { traceId: context.traceId } : {};
}
