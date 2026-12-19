/**
 * SEP-414 W3C Trace Context propagation in MCP `params._meta` (`traceparent`, `tracestate`)
 * and lightweight OpenTelemetry GenAI/MCP structured log fields.
 *
 * Workers auto-tracing stays disabled in wrangler.jsonc (STS policy forbids outbound-URL traces);
 * this helper extracts only caller-supplied W3C trace context and logs closed-vocabulary MCP
 * metadata (method, published tool name, protocol version, traceId) — never tokens, raw arguments,
 * query text, or URLs.
 */

export type TraceContext = {
  traceparent: string;
  traceId: string;
  tracestate?: string;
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

/** Parse and validate W3C `traceparent` (and optional `tracestate`) from JSON-RPC `params._meta`. */
export function extractTraceContext(params: unknown): TraceContext | undefined {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return undefined;
  const meta = (params as Record<string, unknown>)['_meta'];
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined;
  const rawTraceparent = (meta as Record<string, unknown>)['traceparent'];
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
  const rawTracestate = (meta as Record<string, unknown>)['tracestate'];
  const tracestate =
    typeof rawTracestate === 'string' && TRACESTATE_PATTERN.test(rawTracestate)
      ? rawTracestate
      : undefined;
  return {
    traceparent: rawTraceparent,
    traceId,
    ...(tracestate !== undefined ? { tracestate } : {}),
  };
}

/** Build upstream HTTP headers for a validated W3C trace context. */
export function traceHeaders(trace: TraceContext | undefined): Record<string, string> {
  if (!trace) return {};
  return {
    traceparent: trace.traceparent,
    ...(trace.tracestate !== undefined ? { tracestate: trace.tracestate } : {}),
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
