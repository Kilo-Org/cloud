import { z } from 'zod';
import { InternalReadProxyServiceErrorSchema } from './internal-read-proxy';

export const INTERNAL_READ_PROXY_AE_ALLOWED_DATASETS = [
  'auto_routing_classifier_metrics_v2',
  'kiloclaw_events',
  'kiloclaw_controller_telemetry',
  'kilo_internal_auth',
  'o11y_api_metrics',
  'o11y_session_metrics',
  'session_sync_metrics',
] as const;

export const InternalReadProxyAeSqlRequestSchema = z.strictObject({
  sql: z.string().trim().min(1).max(16_384),
  maxRows: z.number().int().min(1).max(1_000).optional(),
  timeoutMs: z.number().int().min(1_000).max(30_000).optional(),
});
export type InternalReadProxyAeSqlRequest = z.infer<typeof InternalReadProxyAeSqlRequestSchema>;

export const InternalReadProxyAeColumnSchema = z.strictObject({
  name: z.string(),
  type: z.string(),
});

export const InternalReadProxyAeSqlResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    columns: z.array(InternalReadProxyAeColumnSchema),
    rows: z.array(z.array(z.unknown())).max(1_000),
    rowCount: z.number().int().min(0).max(1_000),
    truncated: z.boolean(),
    durationMs: z.number().int().nonnegative(),
  }),
  InternalReadProxyServiceErrorSchema,
]);
export type InternalReadProxyAeSqlResult = z.infer<typeof InternalReadProxyAeSqlResultSchema>;
