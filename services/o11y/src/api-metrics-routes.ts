import type { Context, Hono } from 'hono';
import { validator } from 'hono/validator';
import {
  API_METRICS_INGEST_PATH,
  ApiMetricsBatchSchema,
  ApiMetricsIngestSchema,
  ApiMetricsParamsSchema,
  ProviderNameSchema,
  StreamOutcomeSchema,
} from '@kilocode/app-shared/observability';
import { writeApiMetricsDataPoint, writeApiMetricsDataPoints } from './o11y-analytics';
import { getVerifiedStsWorkload, requireAdmin } from './admin-middleware';

export {
  ApiMetricsBatchSchema,
  ApiMetricsIngestSchema,
  ApiMetricsParamsSchema,
  ProviderNameSchema,
  StreamOutcomeSchema,
};

const validateApiMetrics = validator('json', (value, c: Context<{ Bindings: Env }>) => {
  const parsed = Array.isArray(value)
    ? ApiMetricsBatchSchema.safeParse(value)
    : ApiMetricsParamsSchema.safeParse(value);
  if (!parsed.success) {
    return c.json(
      {
        success: false,
        error: 'Invalid request body',
        issues: parsed.error.issues,
      },
      400
    );
  }
  return parsed.data;
});

export function registerApiMetricsRoutes(app: Hono<{ Bindings: Env }>): void {
  app.post(
    API_METRICS_INGEST_PATH,
    requireAdmin('apiMetricsWrite'),
    validateApiMetrics,
    async c => {
      const body = c.req.valid('json');
      const clientName = getVerifiedStsWorkload(c.req.raw);
      if (clientName === undefined) return c.body(null, 500);
      if (Array.isArray(body)) {
        writeApiMetricsDataPoints(body, clientName, c.env, p => c.executionCtx.waitUntil(p));
      } else {
        writeApiMetricsDataPoint(body, clientName, c.env, p => c.executionCtx.waitUntil(p));
      }
      return c.body(null, 204);
    }
  );
}
