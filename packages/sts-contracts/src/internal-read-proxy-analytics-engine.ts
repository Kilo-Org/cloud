import { z } from 'zod';
import {
  INTERNAL_READ_PROXY_MAX_RESULT_ROWS,
  InternalReadProxyServiceErrorSchema,
} from './internal-read-proxy';
import internalReadProxyCliContract from './internal-read-proxy-cli';

/** The Analytics Engine binding that writers attach to the internal-auth counter dataset. */
export const INTERNAL_AUTH_ANALYTICS_BINDING = 'INTERNAL_AUTH_COUNTER';

/** The internal-auth counter dataset written by workers and relayed to Axiom by o11y. */
export const INTERNAL_AUTH_ANALYTICS_DATASET = 'kilo_internal_auth';

/** The auto-routing classifier metrics dataset (v2 slim-mirror schema). */
export const AUTO_ROUTING_CLASSIFIER_METRICS_DATASET = 'auto_routing_classifier_metrics_v2';

/** The API metrics dataset written by the gateway and queried by o11y alerting. */
export const O11Y_API_METRICS_DATASET = 'o11y_api_metrics';

/** The session metrics dataset written by session-ingest and queried by o11y. */
export const O11Y_SESSION_METRICS_DATASET = 'o11y_session_metrics';

export const INTERNAL_READ_PROXY_AE_ALLOWED_DATASETS = [
  AUTO_ROUTING_CLASSIFIER_METRICS_DATASET,
  'kiloclaw_events',
  'kiloclaw_controller_telemetry',
  INTERNAL_AUTH_ANALYTICS_DATASET,
  O11Y_API_METRICS_DATASET,
  O11Y_SESSION_METRICS_DATASET,
  'session_sync_metrics',
] as const;

export const InternalReadProxyAeSqlRequestSchema = z.strictObject({
  sql: z
    .string()
    .trim()
    .min(1)
    .max(internalReadProxyCliContract.bounds.analyticsEngine.maxSqlChars),
  maxRows: z
    .number()
    .int()
    .min(internalReadProxyCliContract.bounds.analyticsEngine.minMaxRows)
    .max(INTERNAL_READ_PROXY_MAX_RESULT_ROWS)
    .optional(),
  timeoutMs: z
    .number()
    .int()
    .min(internalReadProxyCliContract.bounds.analyticsEngine.minTimeoutMs)
    .max(internalReadProxyCliContract.bounds.analyticsEngine.maxTimeoutMs)
    .optional(),
});

export const INTERNAL_READ_PROXY_AE_MAX_COLUMNS =
  internalReadProxyCliContract.bounds.maxResultColumns;

export const InternalReadProxyAeColumnSchema = z.strictObject({
  name: z.string(),
  type: z.string(),
});

export const InternalReadProxyAeSqlResultSchema = z
  .discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('ok'),
      columns: z.array(InternalReadProxyAeColumnSchema).max(INTERNAL_READ_PROXY_AE_MAX_COLUMNS),
      rows: z
        .array(z.array(z.unknown()).max(INTERNAL_READ_PROXY_AE_MAX_COLUMNS))
        .max(INTERNAL_READ_PROXY_MAX_RESULT_ROWS),
      rowCount: z.number().int().min(0).max(INTERNAL_READ_PROXY_MAX_RESULT_ROWS),
      truncated: z.boolean(),
      durationMs: z.number().int().nonnegative(),
    }),
    InternalReadProxyServiceErrorSchema,
  ])
  .superRefine((result, ctx) => {
    if (result.status !== 'ok') return;
    if (result.rowCount !== result.rows.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['rowCount'],
        message: 'rowCount must equal rows.length',
      });
    }
    for (const [index, row] of result.rows.entries()) {
      if (row.length !== result.columns.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['rows', index],
          message: 'row width must equal columns.length',
        });
      }
    }
  });
export type InternalReadProxyAeSqlResult = z.infer<typeof InternalReadProxyAeSqlResultSchema>;
