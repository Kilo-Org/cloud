/**
 * SEP-414 W3C Trace Context & Baggage propagation in MCP `params._meta`
 * (`traceparent`, `tracestate`, `baggage`) with HTTP header fallback, plus
 * lightweight OpenTelemetry GenAI/MCP structured log fields.
 *
 * Workers auto-tracing stays disabled in wrangler.jsonc (STS policy forbids
 * outbound-URL traces); this helper extracts only caller-supplied W3C trace
 * context and logs closed-vocabulary MCP metadata (method, published tool name,
 * protocol version, traceId) — never tokens, raw arguments, query text, or URLs.
 */

export type TraceContext = {
  traceparent: string;
  traceId: string;
  tracestate?: string;
  baggage?: string;
};

/**
 * W3C Trace Context level 1 `traceparent`: `version-traceId-parentId-flags`.
 * Version `ff`, all-zero trace-id, and all-zero parent-id are invalid per W3C spec.
 */
const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ALL_ZERO_TRACE_ID = '00000000000000000000000000000000';
const ALL_ZERO_PARENT_ID = '0000000000000000';
/** Printable ASCII (0x20-0x7E) bounded to 512 bytes; rejects control characters and CR/LF. */
const TRACESTATE_PATTERN = /^[\x20-\x7e]{1,512}$/;
/** W3C Baggage max 8192 bytes of printable ASCII (0x20-0x7E); rejects control chars and CR/LF. */
const BAGGAGE_PATTERN = /^[\x20-\x7e]{1,8192}$/;

function validOptionalHeader(raw: unknown, pattern: RegExp): string | undefined {
  return typeof raw === 'string' && pattern.test(raw) ? raw : undefined;
}

/**
 * Parse and validate W3C `traceparent` (plus optional `tracestate` and `baggage`)
 * from JSON-RPC `params._meta`, falling back to standard HTTP request headers
 * when `_meta.traceparent` is absent.
 */
export function extractTraceContext(params: unknown, request?: Request): TraceContext | undefined {
  const meta =
    typeof params === 'object' &&
    params !== null &&
    !Array.isArray(params) &&
    typeof (params as Record<string, unknown>)['_meta'] === 'object' &&
    (params as Record<string, unknown>)['_meta'] !== null &&
    !Array.isArray((params as Record<string, unknown>)['_meta'])
      ? ((params as Record<string, unknown>)['_meta'] as Record<string, unknown>)
      : undefined;

  const metaTraceparent = meta ? meta['traceparent'] : undefined;
  const fromMeta = typeof metaTraceparent === 'string';
  const rawTraceparent = fromMeta ? metaTraceparent : request?.headers.get('traceparent')?.trim();
  if (typeof rawTraceparent !== 'string') return undefined;

  const match = TRACEPARENT_PATTERN.exec(rawTraceparent);
  if (!match) return undefined;
  const version = match[1];
  const traceId = match[2];
  const parentId = match[3];
  if (
    !version ||
    !traceId ||
    !parentId ||
    version === 'ff' ||
    traceId === ALL_ZERO_TRACE_ID ||
    parentId === ALL_ZERO_PARENT_ID
  ) {
    return undefined;
  }

  // W3C Trace Context requires tracestate/baggage to accompany their own
  // traceparent; never mix `_meta.traceparent` with unrelated HTTP headers.
  const rawTracestate = fromMeta
    ? meta?.['tracestate']
    : request?.headers.get('tracestate')?.trim();
  const rawBaggage = fromMeta ? meta?.['baggage'] : request?.headers.get('baggage')?.trim();

  const tracestate = validOptionalHeader(rawTracestate, TRACESTATE_PATTERN);
  const baggage = validOptionalHeader(rawBaggage, BAGGAGE_PATTERN);

  return {
    traceparent: rawTraceparent,
    traceId,
    ...(tracestate !== undefined ? { tracestate } : {}),
    ...(baggage !== undefined ? { baggage } : {}),
  };
}

/** Build upstream HTTP headers for a validated W3C trace context. */
export function traceHeaders(trace: TraceContext | undefined): Record<string, string> {
  if (!trace) return {};
  return {
    traceparent: trace.traceparent,
    ...(trace.tracestate !== undefined ? { tracestate: trace.tracestate } : {}),
    ...(trace.baggage !== undefined ? { baggage: trace.baggage } : {}),
  };
}

/** Emit one OpenTelemetry GenAI/MCP semantic-convention log line for a traced MCP request. */
export function logTracedMcpOperation(input: {
  trace: TraceContext;
  method: string;
  protocolVersion: string;
  toolName?: string;
  success: boolean;
  durationMs: number;
}): void {
  console.info(
    JSON.stringify({
      event: 'mcp.server.operation',
      traceId: input.trace.traceId,
      'mcp.method.name': input.method,
      'mcp.protocol.version': input.protocolVersion,
      ...(input.toolName !== undefined ? { 'gen_ai.tool.name': input.toolName } : {}),
      success: input.success,
      durationMs: Math.round(input.durationMs * 100) / 100,
    })
  );
}
