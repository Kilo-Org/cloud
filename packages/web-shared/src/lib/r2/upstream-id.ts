import {
  aiProviderMetadataBucketName,
  aiProviderMetadataKey,
  scheduleAiProviderMetadataArchive,
} from '@kilocode/web-shared/lib/r2/ai-provider-metadata-bucket';
import * as z from 'zod';

const LOG_SOURCE = 'upstream-id';

/**
 * Receives the id the upstream provider gave its response, such as an OpenRouter `gen-…` id. The
 * gateway answers with the usage id instead, so this archive is where the upstream id is kept.
 */
export type UpstreamIdCapture = {
  /** Only the first id is kept. */
  captureUpstreamId: (upstreamId: string) => void;
};

/**
 * A `<usage_id>.json` object in the AI provider metadata bucket for a request that has no routing
 * decision to archive (embeddings, transcriptions, FIM and System One). Requests with a routing
 * decision keep the upstream id in its `upstream_id` instead.
 */
export const UpstreamIdRecordSchema = z.object({
  schema_version: z.literal(1),
  /** The `microdollar_usage` id of the request, which the gateway returned as the response id. */
  usage_id: z.uuid(),
  created_at: z.iso.datetime(),
  upstream_id: z.string(),
});

export type UpstreamIdRecord = z.infer<typeof UpstreamIdRecordSchema>;

/**
 * Archives the upstream id of one request after the response, or does nothing when the bucket is
 * not configured or no upstream id was captured by then. Failures never reach the request.
 */
export function createUpstreamIdArchive(usageId: string): UpstreamIdCapture | undefined {
  const bucket = aiProviderMetadataBucketName(LOG_SOURCE);
  if (!bucket) return undefined;
  let upstreamId: string | undefined;
  const createdAt = new Date().toISOString();
  scheduleAiProviderMetadataArchive({
    bucket,
    logSource: LOG_SOURCE,
    logContext: { usageId },
    key: aiProviderMetadataKey(usageId),
    body: () =>
      upstreamId === undefined
        ? null
        : JSON.stringify({
            schema_version: 1,
            usage_id: usageId,
            created_at: createdAt,
            upstream_id: upstreamId,
          } satisfies UpstreamIdRecord),
  });
  return {
    captureUpstreamId(id) {
      upstreamId ??= id;
    },
  };
}

/** Whether an AI provider metadata object holds only an upstream id, not a routing decision. */
export function isUpstreamIdRecord(body: string): boolean {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return false;
  }
  return UpstreamIdRecordSchema.strict().safeParse(json).success;
}
