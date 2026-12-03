import { z } from 'zod';

const legacySchema = z.strictObject({
  r2Key: z.string().min(1),
  kiloUserId: z.string().min(1),
  sessionId: z.string().min(1),
  ingestVersion: z.number(),
  ingestedAt: z.number(),
});

const scopedSchema = z.strictObject({
  scopedUploadV1: legacySchema.extend({ expectedOrganizationId: z.uuid().nullable() }),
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
