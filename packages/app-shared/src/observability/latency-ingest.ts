import { z } from 'zod';

/** Shared wire contract for the mobile client and the latency-ingest worker. */
export const LATENCY_INGEST_PATH = '/v1/latency';
export const MAX_PAYLOAD_BYTES = 64 * 1024;
export const MAX_BATCH_SAMPLES = 50;

export const LatencySampleSchema = z
  .object({
    requestId: z.string(),
    procedures: z.array(z.string()),
    ttfbMs: z.number(),
    totalMs: z.number(),
    status: z.number(),
    ok: z.boolean(),
  })
  .strict();

export const LatencyBatchSchema = z.object({ samples: z.array(LatencySampleSchema) }).strict();

export type LatencySample = z.infer<typeof LatencySampleSchema>;
export type LatencyBatch = z.infer<typeof LatencyBatchSchema>;
