import { z } from 'zod';

export const USAGE_QUEUE_DEPTH_PATH = '/alerting/usage-queue-depth';
export const USAGE_WRITER_COUNTS_PATH = '/alerting/usage-writer-counts';

const count = z.int().nonnegative();
export const UsageWriterCountsSchema = z
  .object({
    rejected: count,
    failed: count,
    recentSuccesses: count,
    // Required: older o11y responses lack a denominator and cannot establish health.
    estimatedSuccesses: z.number().nonnegative(),
  })
  .refine(writer => writer.estimatedSuccesses >= writer.recentSuccesses);

export const UsageQueueDepthSchema = z.object({
  observedAtMs: count,
  backlog: count,
});

export const UsageWriterObservationSchema = z.object({
  observedAtMs: count,
  writer: UsageWriterCountsSchema,
});
