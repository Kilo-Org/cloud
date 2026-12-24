import { z } from 'zod';

function isSafeKeySegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.includes('/') &&
    !segment.includes('\u0000')
  );
}

/**
 * True only when `r2Key` is a staged ingest object belonging to `(kiloUserId, sessionId)` under
 * `ingest/<kiloUserId>/<sessionId>/<requestId>`.
 */
export function isValidStagedIngestKey(
  kiloUserId: string,
  sessionId: string,
  r2Key: string
): boolean {
  if (!isSafeKeySegment(kiloUserId) || !isSafeKeySegment(sessionId)) return false;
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

// Older consumers have no way to route a scoped envelope to its session or R2 body.
export function encodeIngestQueueMessage(message: IngestQueueMessage) {
  return message.expectedOrganizationId === undefined ? message : { scopedUploadV1: message };
}

export function decodeIngestQueueMessage(body: unknown): IngestQueueMessage | null {
  if (typeof body === 'object' && body !== null && 'scopedUploadV1' in body) {
    const parsed = scopedSchema.safeParse(body);
    return parsed.success ? parsed.data.scopedUploadV1 : null;
  }
  const parsed = legacySchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}
