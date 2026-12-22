import type { Hono } from 'hono';
import { zodJsonValidator } from '@kilocode/worker-utils';
import {
  API_METRICS_INGEST_PATH,
  ApiMetricsParamsSchema,
  ProviderNameSchema,
  StreamOutcomeSchema,
} from '@kilocode/app-shared/observability';
import { writeApiMetricsDataPoint } from './o11y-analytics';
import { requireAdmin } from './admin-middleware';

export { ApiMetricsParamsSchema, ProviderNameSchema, StreamOutcomeSchema };

export function registerApiMetricsRoutes(app: Hono<{ Bindings: Env }>): void {
  app.post(
    API_METRICS_INGEST_PATH,
    requireAdmin('apiMetricsWrite'),
    zodJsonValidator(ApiMetricsParamsSchema),
    async c => {
      const params = c.req.valid('json');
      writeApiMetricsDataPoint(params, 'kilo-gateway', c.env, p => c.executionCtx.waitUntil(p));
      return c.body(null, 204);
    }
  );
}
