import { z } from 'zod';

export const USAGE_QUEUE_DEPTH_PATH = '/alerting/usage-queue-depth';
export const USAGE_WRITER_COUNTS_PATH = '/alerting/usage-writer-counts';

/**
 * Runtime-neutral contract for usage-writer telemetry shared by the web emitters
 * and the o11y health query. Keep all route, event, field, caller, entrypoint,
 * and outcome literals here so the query cannot drift from the emitted lines.
 */
export const USAGE_WRITER_TELEMETRY = {
  route: '/api/internal/usage/record',
  events: {
    admission: 'usage_writer_admission',
    completion: 'usage_record_completion',
  },
  fields: {
    event: 'event',
    writerCaller: 'writer_caller',
    writerClass: 'writer_class',
    entrypoint: 'entrypoint',
    outcome: 'outcome',
    sampleRate: 'sample_rate',
  },
  writerCaller: {
    queue: 'queue',
  },
  entrypoints: {
    gateway: 'gateway',
    writerEndpoint: 'writer_endpoint',
    unknown: 'unknown',
  },
  outcomes: {
    admitted: 'admitted',
    rejected: 'rejected',
    recorded: 'recorded',
    duplicate: 'duplicate',
    error: 'error',
    notRecorded: 'not_recorded',
  },
} as const;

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
