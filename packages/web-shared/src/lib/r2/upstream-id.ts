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
  /**
   * The id usage accounting read from the upstream response, which the client-facing rewrite may
   * never have seen, such as when the client left first. Awaited at upload time, and only when
   * `captureUpstreamId` was not called by then.
   */
  captureUpstreamIdFallback: (upstreamId: Promise<string | null | undefined>) => void;
};

/**
 * Holds the fallback id promise so that a rejection never goes unhandled, and reads it at upload
 * time. A rejected or empty fallback is no id.
 */
export function createUpstreamIdFallback() {
  let fallback: Promise<string | undefined> | undefined;
  return {
    capture: (upstreamId: Promise<string | null | undefined>) => {
      fallback = upstreamId.then(
        id => id || undefined,
        () => undefined
      );
    },
    read: async () => await fallback,
  };
}

/**
 * What Kilo itself knows about a request, as opposed to the routing decision or upstream
 * metadata, under `kilo` in a `<usage_id>.json` object.
 */
export const KiloRequestFactsSchema = z.object({
  /**
   * The id the upstream provider gave its response, such as an OpenRouter `gen-…` id. The client
   * saw the usage id instead. Absent when the response carried none.
   */
  upstream_id: z.string().optional(),
  /** The `x-vercel-id` of the gateway request, which finds its function invocation in Vercel. */
  vercel_request_id: z.string().optional(),
  /** The region the gateway function ran in (`VERCEL_REGION`), such as `fra1` or `sfo1`. */
  vercel_region: z.string().optional(),
});

export type KiloRequestFacts = z.infer<typeof KiloRequestFactsSchema>;

/** The `kilo` facts to archive, or undefined when there are none. */
export function kiloRequestFacts(
  upstreamId: string | undefined,
  vercelRequestId: string | null
): KiloRequestFacts | undefined {
  const vercelRegion = process.env.VERCEL_REGION;
  if (upstreamId === undefined && !vercelRequestId && !vercelRegion) return undefined;
  return {
    ...(upstreamId !== undefined ? { upstream_id: upstreamId } : {}),
    ...(vercelRequestId ? { vercel_request_id: vercelRequestId } : {}),
    ...(vercelRegion ? { vercel_region: vercelRegion } : {}),
  };
}

/**
 * A `<usage_id>.json` object in the AI provider metadata bucket for a request that has no routing
 * decision to archive (embeddings, transcriptions, FIM and System One). Requests with a routing
 * decision keep the same `kilo` facts in that record instead.
 */
export const UpstreamIdRecordSchema = z.object({
  schema_version: z.literal(1),
  /** The `microdollar_usage` id of the request, which the gateway returned as the response id. */
  usage_id: z.uuid(),
  created_at: z.iso.datetime(),
  kilo: KiloRequestFactsSchema.extend({ upstream_id: z.string() }),
});

export type UpstreamIdRecord = z.infer<typeof UpstreamIdRecordSchema>;

/**
 * Archives the upstream id of one request after the response, or does nothing when the bucket is
 * not configured or no upstream id was captured by then. Failures never reach the request.
 */
export function createUpstreamIdArchive(
  usageId: string,
  vercelRequestId: string | null
): UpstreamIdCapture | undefined {
  const bucket = aiProviderMetadataBucketName(LOG_SOURCE);
  if (!bucket) return undefined;
  let upstreamId: string | undefined;
  const fallback = createUpstreamIdFallback();
  const createdAt = new Date().toISOString();
  scheduleAiProviderMetadataArchive({
    bucket,
    logSource: LOG_SOURCE,
    logContext: { usageId },
    key: aiProviderMetadataKey(usageId),
    body: async () => {
      if (upstreamId === undefined) {
        // The rewrite may capture an id while this awaits, and that id wins.
        const fallbackId = await fallback.read();
        upstreamId ??= fallbackId;
      }
      return upstreamId === undefined
        ? null
        : JSON.stringify({
            schema_version: 1,
            usage_id: usageId,
            created_at: createdAt,
            kilo: { ...kiloRequestFacts(upstreamId, vercelRequestId), upstream_id: upstreamId },
          } satisfies UpstreamIdRecord);
    },
  });
  return {
    captureUpstreamId(id) {
      upstreamId ??= id;
    },
    captureUpstreamIdFallback: fallback.capture,
  };
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** Whether an AI provider metadata object holds only an upstream id, not a routing decision. */
export function isUpstreamIdRecord(body: string): boolean {
  return UpstreamIdRecordSchema.strict().safeParse(parseJson(body)).success;
}

const KiloFactsEnvelopeSchema = z.object({ kilo: KiloRequestFactsSchema });

/** The upstream id in an AI provider metadata object of either kind, or null. */
export function archivedUpstreamId(body: string): string | null {
  const parsed = KiloFactsEnvelopeSchema.safeParse(parseJson(body));
  return (parsed.success && parsed.data.kilo.upstream_id) || null;
}
