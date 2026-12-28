import { z } from 'zod';
import { parseQueueTraceContext, toQueueTraceCarrier } from '../trace';

function hasDisallowedPathChar(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f || char === '\\') return true;
  }
  return false;
}

function isSafeKeySegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.includes('/') &&
    !hasDisallowedPathChar(segment)
  );
}

function isSafeUserIdPath(kiloUserId: string): boolean {
  if (
    kiloUserId.length === 0 ||
    kiloUserId.startsWith('/') ||
    kiloUserId.endsWith('/') ||
    kiloUserId.includes('//') ||
    hasDisallowedPathChar(kiloUserId)
  ) {
    return false;
  }
  return kiloUserId.split('/').every(isSafeKeySegment);
}

/**
 * True only when `r2Key` is a staged ingest object belonging to `(kiloUserId, sessionId)` under
 * `ingest/<kiloUserId>/<sessionId>/<requestId>`. Kilo user IDs may contain `/` (for example
 * `oauth/google:…`), while path traversal segments, empty segments, backslashes, and control
 * characters are refused, and `sessionId` and `<requestId>` remain single safe segments.
 */
export function isValidStagedIngestKey(
  kiloUserId: string,
  sessionId: string,
  r2Key: string
): boolean {
  if (!isSafeUserIdPath(kiloUserId) || !isSafeKeySegment(sessionId)) return false;
  const prefix = `ingest/${kiloUserId}/${sessionId}/`;
  if (!r2Key.startsWith(prefix)) return false;
  return isSafeKeySegment(r2Key.slice(prefix.length));
}

const traceContextSchema = z.strictObject({
  traceparent: z.string().min(1),
  tracestate: z.string().optional(),
});

const baseMessageSchema = z.strictObject({
  r2Key: z.string().min(1),
  kiloUserId: z.string().min(1),
  sessionId: z.string().min(1),
  ingestVersion: z.number(),
  ingestedAt: z.number(),
  trace_context: traceContextSchema.optional(),
});

const legacySchema = baseMessageSchema.refine(
  message => isValidStagedIngestKey(message.kiloUserId, message.sessionId, message.r2Key),
  { message: 'Staged R2 key does not match queue message identity' }
);

const scopedSchema = z.strictObject({
  scopedUploadV1: baseMessageSchema
    .extend({ expectedOrganizationId: z.uuid().nullable() })
    .refine(
      message => isValidStagedIngestKey(message.kiloUserId, message.sessionId, message.r2Key),
      { message: 'Staged R2 key does not match queue message identity' }
    ),
});

export type IngestQueueMessage = z.infer<typeof legacySchema> & {
  expectedOrganizationId?: string | null;
};

/**
 * Re-validate a queued `trace_context` before schema parsing so a malformed carrier
 * drops only the trace context and never the ingest payload. Unknown sibling keys stay
 * in the body for the strict envelope schemas to reject.
 */
function sanitizeTraceContext(body: unknown): unknown {
  if (
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body) ||
    !Object.hasOwn(body, 'trace_context')
  ) {
    return body;
  }
  const { trace_context: rawCarrier, ...rest } = body as Record<string, unknown>;
  const traceContext = toQueueTraceCarrier(parseQueueTraceContext(rawCarrier));
  return traceContext.trace_context === undefined ? rest : { ...rest, ...traceContext };
}

// Older consumers have no way to route a scoped envelope to its session or R2 body.
export function encodeIngestQueueMessage(message: IngestQueueMessage) {
  const sanitized = sanitizeTraceContext(message) as IngestQueueMessage;
  return sanitized.expectedOrganizationId === undefined ? sanitized : { scopedUploadV1: sanitized };
}

export function decodeIngestQueueMessage(body: unknown): IngestQueueMessage | null {
  if (typeof body === 'object' && body !== null && 'scopedUploadV1' in body) {
    const envelope = body as Record<string, unknown>;
    const normalized = {
      ...envelope,
      scopedUploadV1: sanitizeTraceContext(envelope['scopedUploadV1']),
    };
    const parsed = scopedSchema.safeParse(normalized);
    return parsed.success ? parsed.data.scopedUploadV1 : null;
  }
  const parsed = legacySchema.safeParse(sanitizeTraceContext(body));
  return parsed.success ? parsed.data : null;
}
