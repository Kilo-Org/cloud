import { z } from 'zod';

/** The only route the latency-ingest worker serves. */
export const LATENCY_INGEST_PATH = '/v1/latency';

/** Reject a request whose raw body is larger than this before parsing it. */
export const MAX_PAYLOAD_BYTES = 64 * 1024;

/** Reject a batch with more samples than this. */
export const MAX_BATCH_SAMPLES = 50;

/** One measured tRPC HTTP call, as sent by the mobile app and accepted by the worker. */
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
