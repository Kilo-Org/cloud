import { isRequestId } from '@kilocode/app-shared/app-version';
import { z } from 'zod';

/** The only route the latency-ingest worker serves. */
export const LATENCY_INGEST_PATH = '/v1/latency';

/** Reject a request whose raw body is larger than this before parsing it. */
export const MAX_PAYLOAD_BYTES = 64 * 1024;

/** Reject a batch with more samples than this. */
export const MAX_BATCH_SAMPLES = 50;

/** Reject a sample carrying more procedure paths than this. */
export const MAX_PROCEDURES_PER_SAMPLE = 32;

/** Reject an individual procedure path longer than this. */
export const MAX_PROCEDURE_LENGTH = 128;

/** A dot-separated tRPC procedure path made of bounded ASCII slug characters. */
export const PROCEDURE_PATTERN = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;

/** A single procedure path: bounded length and shape. */
const ProcedureSchema = z.string().max(MAX_PROCEDURE_LENGTH).regex(PROCEDURE_PATTERN);

export const LatencySampleSchema = z
  .object({
    requestId: z.string().refine(isRequestId, 'Invalid request id'),
    procedures: z.array(ProcedureSchema).max(MAX_PROCEDURES_PER_SAMPLE),
    ttfbMs: z.number(),
    totalMs: z.number(),
    status: z.number(),
    ok: z.boolean(),
  })
  .strict();
export type LatencySample = z.infer<typeof LatencySampleSchema>;

export const LatencyBatchSchema = z.object({ samples: z.array(LatencySampleSchema) }).strict();
export type LatencyBatch = z.infer<typeof LatencyBatchSchema>;
