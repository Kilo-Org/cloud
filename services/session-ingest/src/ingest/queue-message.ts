import { z } from 'zod';
import { parseQueueTraceContext, toQueueTraceCarrier, type QueueTraceCarrier } from '../trace';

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

const baseMessageSchema = z.strictObject({
  r2Key: z.string().min(1),
  kiloUserId: z.string().min(1),
  sessionId: z.string().min(1),
  ingestVersion: z.number(),
  ingestedAt: z.number(),
  // Accepted as raw input so malformed or oversized trace metadata is discarded below
  // instead of rejecting an otherwise valid ingest message.
  trace_context: z.unknown().optional(),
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

export type IngestQueueMessage = Omit<z.infer<typeof legacySchema>, 'trace_context'> &
  QueueTraceCarrier & {
    expectedOrganizationId?: string | null;
  };

function withValidatedTraceContext<T extends { trace_context?: unknown }>(
  message: T
): Omit<T, 'trace_context'> & QueueTraceCarrier {
  const { trace_context: raw, ...rest } = message;
  const trace = parseQueueTraceContext(raw);
  return trace ? { ...rest, ...toQueueTraceCarrier(trace) } : rest;
}

// Older consumers have no way to route a scoped envelope to its session or R2 body.
export function encodeIngestQueueMessage(message: IngestQueueMessage) {
  return message.expectedOrganizationId === undefined ? message : { scopedUploadV1: message };
}

export function decodeIngestQueueMessage(body: unknown): IngestQueueMessage | null {
  if (typeof body === 'object' && body !== null && 'scopedUploadV1' in body) {
    const parsed = scopedSchema.safeParse(body);
    return parsed.success ? withValidatedTraceContext(parsed.data.scopedUploadV1) : null;
  }
  const parsed = legacySchema.safeParse(body);
  return parsed.success ? withValidatedTraceContext(parsed.data) : null;
}
