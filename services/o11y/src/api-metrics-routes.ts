import type { Hono } from 'hono';
import { zodJsonValidator } from '@kilocode/worker-utils';
import {
  API_METRICS_INGEST_PATH,
  ApiMetricsParamsSchema,
  ProviderNameSchema,
  StreamOutcomeSchema,
} from '@kilocode/app-shared/observability';
import { writeApiMetricsDataPoint } from './o11y-analytics';
import { getVerifiedStsWorkload, requireAdmin } from './admin-middleware';

export { ApiMetricsParamsSchema, ProviderNameSchema, StreamOutcomeSchema };

export function registerApiMetricsRoutes(app: Hono<{ Bindings: Env }>): void {
  app.post(
    API_METRICS_INGEST_PATH,
    requireAdmin('apiMetricsWrite'),
    zodJsonValidator(ApiMetricsParamsSchema),
    async c => {
      const params = c.req.valid('json');
      const clientName = getVerifiedStsWorkload(c.req.raw);
      if (clientName === undefined) return c.body(null, 500);
      writeApiMetricsDataPoint(params, clientName, c.env, p => c.executionCtx.waitUntil(p));
      return c.body(null, 204);
    }
  );
}
