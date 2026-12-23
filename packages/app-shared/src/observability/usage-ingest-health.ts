import { z } from 'zod';

export const USAGE_INGEST_HEALTH_PATH = '/alerting/usage-ingest-health';
export const USAGE_HEALTH_MAX_AGE_MS = 90_000;

const count = z.int().nonnegative();
export const UsageWriterCountsSchema = z.object({
  rejected: count,
  failed: count,
  recentSuccesses: count,
});

export const UsageIngestHealthSchema = z.object({
  observedAtMs: count,
  backlog: count.nullable(),
  writer: UsageWriterCountsSchema.nullable(),
  hold: z
    .enum([
      'queue_unavailable',
      'queue_backlog_critical',
      'queue_backlog_sustained',
      'writer_unavailable',
      'writer_overloaded',
      'writer_persistence_errors',
      'ingest_recovering',
    ])
    .nullable(),
  healthySinceMs: count.nullable(),
  recovered: z.boolean(),
});

export type UsageIngestHealth = z.infer<typeof UsageIngestHealthSchema>;
