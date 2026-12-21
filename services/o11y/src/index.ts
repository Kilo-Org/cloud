import { WorkerEntrypoint } from 'cloudflare:workers';
import { Hono } from 'hono';
import { RESOURCE_METADATA_PATH, protectedResourceMetadata } from './admin-middleware';
import { registerApiMetricsRoutes } from './api-metrics-routes';
import { evaluateAlerts } from './alerting/evaluate';
import { registerAlertingConfigRoutes } from './alerting/config-routes';
import { SessionMetricsParamsSchema } from './session-metrics-schema';
import type { SessionMetricsParamsInput } from './session-metrics-schema';
import { writeSessionMetricsDataPoint } from './session-metrics-analytics';
import { summarizeInternalAuthCounter } from './internal-auth-counter';
import { runScheduledJobs } from './scheduled';
import { runScheduledSignalShadow } from './signals/shadow-runner';

export { AlertConfigDO } from './alerting/AlertConfigDO';

const app = new Hono<{ Bindings: Env }>();

// RFC 9728 metadata for the STS admin challenge; the ordinary 404 unless STS_ENVIRONMENT is set.
app.get(RESOURCE_METADATA_PATH, c => protectedResourceMetadata(c.env) ?? c.notFound());
registerApiMetricsRoutes(app);
registerAlertingConfigRoutes(app);

export default class extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    return app.fetch(request, this.env, this.ctx);
  }

  async scheduled(controller: ScheduledController): Promise<void> {
    await runScheduledJobs(
      () => evaluateAlerts(this.env, this.ctx),
      () => summarizeInternalAuthCounter(this.env, this.ctx, controller.scheduledTime)
    );
    // Shadow-mode product signals: disabled unless O11Y_SIGNALS_ENABLED is
    // exactly "true", and non-throwing, so this cannot affect alerting.
    await runScheduledSignalShadow({
      O11Y_SIGNALS_ENABLED: this.env.O11Y_SIGNALS_ENABLED,
      SIGNALS_DISPATCH_MODE: this.env.SIGNALS_DISPATCH_MODE,
      SIGNALS_WEBHOOK_URL: this.env.SIGNALS_WEBHOOK_URL,
    });
  }

  /** RPC method called by session-ingest via service binding. */
  async ingestSessionMetrics(params: SessionMetricsParamsInput): Promise<void> {
    const parsed = SessionMetricsParamsSchema.parse(params);
    writeSessionMetricsDataPoint(parsed, this.env, promise => this.ctx.waitUntil(promise));
  }
}
