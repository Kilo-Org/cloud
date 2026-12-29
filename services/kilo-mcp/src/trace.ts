/**
 * SEP-414 W3C Trace Context & Baggage propagation in MCP `params._meta`
 * (`traceparent`, `tracestate`, `baggage`) with HTTP header fallback, plus
 * lightweight OpenTelemetry GenAI/MCP structured log fields.
 *
 * Workers auto-tracing stays disabled in wrangler.jsonc (STS policy forbids
 * outbound-URL traces); this helper extracts only caller-supplied W3C trace
 * context and logs closed-vocabulary MCP metadata (method, published tool name,
 * protocol version, traceId, spanId) — never tokens, raw arguments, query text, or URLs.
 */

import {
  parseTraceparent,
  traceHeaders as sharedTraceHeaders,
  validateTracestate,
} from '../../../packages/ai-gateway-secure-proxy-contracts/src/trace';
import type { ToolErrorClass } from './analytics';
import { JSON_RPC_ERROR_CODES } from './types';

export type TraceContext = {
  traceparent: string;
  traceId: string;
  spanId: string;
  traceFlags?: string;
  tracestate?: string;
  baggage?: string;
};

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
function metaObject(params: unknown): Record<string, unknown> | undefined {
  return typeof params === 'object' &&
    params !== null &&
    !Array.isArray(params) &&
    typeof (params as Record<string, unknown>)['_meta'] === 'object' &&
    (params as Record<string, unknown>)['_meta'] !== null &&
    !Array.isArray((params as Record<string, unknown>)['_meta'])
    ? ((params as Record<string, unknown>)['_meta'] as Record<string, unknown>)
    : undefined;
}

function hasMetaTraceparent(meta: Record<string, unknown> | undefined): boolean {
  return meta !== undefined && Object.prototype.hasOwnProperty.call(meta, 'traceparent');
}

export function extractTraceContext(params: unknown, request?: Request): TraceContext | undefined {
  const meta = metaObject(params);

  const metaTraceparent = meta ? meta['traceparent'] : undefined;
  // Treat any supplied `_meta.traceparent` value (even a non-string) as the
  // authoritative one; a malformed value must not fall back to HTTP headers.
  const fromMeta = hasMetaTraceparent(meta);
  const rawMetaTraceparent = typeof metaTraceparent === 'string' ? metaTraceparent : undefined;
  const rawTraceparent = fromMeta
    ? rawMetaTraceparent
    : request?.headers.get('traceparent')?.trim();
  const parsed = parseTraceparent(rawTraceparent);
  if (!parsed) return undefined;

  // W3C Trace Context requires tracestate/baggage to accompany their own
  // traceparent; never mix `_meta.traceparent` with unrelated HTTP headers.
  const rawTracestate = fromMeta
    ? meta?.['tracestate']
    : request?.headers.get('tracestate')?.trim();
  const rawBaggage = fromMeta ? meta?.['baggage'] : request?.headers.get('baggage')?.trim();

  const tracestate = validateTracestate(
    typeof rawTracestate === 'string' ? rawTracestate : undefined
  );
  const baggage = validOptionalHeader(rawBaggage, BAGGAGE_PATTERN);

  return {
    traceparent: parsed.traceparent,
    traceId: parsed.traceId,
    // parseTraceparent validated `version-traceId-parentId-flags`; parent-id is
    // the caller's span id at fixed offsets 36..52.
    spanId: parsed.traceparent.slice(36, 52),
    // W3C trace-flags field at fixed offsets 53..55 (exact two hex chars, preserving bits).
    traceFlags: parsed.traceparent.slice(53, 55),
    ...(tracestate !== undefined ? { tracestate } : {}),
    ...(baggage !== undefined ? { baggage } : {}),
  };
}

function randomHex(bytes: number): string {
  const buffer = new Uint8Array(bytes);
  for (;;) {
    crypto.getRandomValues(buffer);
    let hex = '';
    for (const byte of buffer) hex += byte.toString(16).padStart(2, '0');
    if (!/^0+$/.test(hex)) return hex;
  }
}

/** Start a fresh sampled W3C trace context for an MCP operation with no inbound traceparent. */
export function createServerTraceContext(): TraceContext {
  const traceId = randomHex(16);
  const spanId = randomHex(8);
  const traceparent = `00-${traceId}-${spanId}-01`;
  return { traceparent, traceId, spanId, traceFlags: '01' };
}

/**
 * Resolve the trace context for an MCP request: use a valid inbound context
 * when present, otherwise start a server trace. Outbound propagation keeps an
 * absent inbound context unset only when the caller supplied a malformed one
 * (which must never be forwarded); otherwise it propagates the server trace.
 */
export function resolveMcpTraceContext(
  params: unknown,
  request?: Request
): { trace: TraceContext; propagationTrace: TraceContext | undefined } {
  const inbound = extractTraceContext(params, request);
  if (inbound) return { trace: inbound, propagationTrace: inbound };

  const headerTraceparent = request?.headers.get('traceparent');
  const supplied =
    hasMetaTraceparent(metaObject(params)) ||
    (headerTraceparent !== null && headerTraceparent !== undefined);
  const trace = createServerTraceContext();
  return { trace, propagationTrace: supplied ? undefined : trace };
}

/** Build upstream HTTP headers for a validated W3C trace context. */
export function traceHeaders(trace: TraceContext | undefined): Record<string, string> {
  if (!trace) return {};
  return {
    ...sharedTraceHeaders(trace),
    ...(trace.baggage !== undefined ? { baggage: trace.baggage } : {}),
  };
}

/** Exhaustive map of `ToolErrorClass` members so drift fails typecheck. */
const TRACE_ERROR_CLASSES: Record<ToolErrorClass, true> = {
  auth_failure: true,
  unknown_path: true,
  schema_invalid: true,
  invalid_params: true,
  unknown_tool: true,
  upstream_unreachable: true,
  upstream_unreachable_ambiguous: true,
  upstream_error: true,
  internal_error: true,
  unknown: true,
};

/** Closed vocabulary for the OTel `error.type` log attribute (ToolErrorClass plus method_not_found). */
const TRACE_ERROR_TYPES = new Set<string>([
  ...Object.keys(TRACE_ERROR_CLASSES),
  'method_not_found',
]);

/** Normalize an error classification to the bounded trace vocabulary. */
export function boundedTraceErrorType(errorType: string): string {
  return TRACE_ERROR_TYPES.has(errorType) ? errorType : 'unknown';
}

/** Closed vocabulary for the OTel `error.code` log attribute. */
const TRACE_ERROR_CODES = new Set<number>(Object.values(JSON_RPC_ERROR_CODES));

/** Normalize a JSON-RPC error code to the bounded trace vocabulary. */
function boundedTraceErrorCode(errorCode: number | undefined): number | undefined {
  return errorCode !== undefined && TRACE_ERROR_CODES.has(errorCode) ? errorCode : undefined;
}

/** Emit one OpenTelemetry GenAI/MCP semantic-convention log line for a traced MCP request. */
export function logTracedMcpOperation(input: {
  trace: TraceContext;
  method: string;
  protocolVersion: string;
  toolName?: string;
  success: boolean;
  durationMs: number;
  errorType?: string;
  errorCode?: number;
}): void {
  const errorCode = input.success === false ? boundedTraceErrorCode(input.errorCode) : undefined;
  console.info(
    JSON.stringify({
      event: 'mcp.server.operation',
      traceId: input.trace.traceId,
      spanId: input.trace.spanId,
      traceFlags: input.trace.traceFlags ?? input.trace.traceparent.slice(53, 55),
      'mcp.method.name': input.method,
      'mcp.protocol.version': input.protocolVersion,
      ...(input.toolName !== undefined ? { 'gen_ai.tool.name': input.toolName } : {}),
      success: input.success,
      ...(input.success === false
        ? { 'error.type': boundedTraceErrorType(input.errorType ?? 'unknown') }
        : {}),
      ...(errorCode !== undefined ? { 'error.code': errorCode } : {}),
      durationMs: Math.round(input.durationMs * 100) / 100,
    })
  );
}
