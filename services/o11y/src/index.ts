import { classifyBindingCaller } from '@kilocode/worker-utils/binding-caller';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { Hono } from 'hono';
import { RESOURCE_METADATA_PATH, protectedResourceMetadata } from './admin-middleware';
import { registerApiMetricsRoutes } from './api-metrics-routes';
import { evaluateAlerts } from './alerting/evaluate';
import { evaluatePagesHealth } from './alerting/pages-health';
import { registerAlertingConfigRoutes } from './alerting/config-routes';
import { SessionMetricsParamsSchema } from './session-metrics-schema';
import type { SessionMetricsParamsInput } from './session-metrics-schema';
import { writeSessionMetricsDataPoint } from './session-metrics-analytics';
import { summarizeInternalAuthCounter } from './internal-auth-counter';
import { runScheduledJobs } from './scheduled';
import { runScheduledSignals } from './signals/tick';

export { AlertConfigDO } from './alerting/AlertConfigDO';
export { SignalStateDO } from './signals/SignalStateDO';

const app = new Hono<{ Bindings: Env }>();

// RFC 9728 metadata for the STS admin challenge; the ordinary 404 unless STS_ENVIRONMENT is set.
app.get(RESOURCE_METADATA_PATH, c => protectedResourceMetadata(c.env) ?? c.notFound());
registerApiMetricsRoutes(app);
registerAlertingConfigRoutes(app);

let warnedUnnamedCaller = false;

/**
 * Only session-ingest writes session metrics. During the rollout a binding with no caller is still
 * admitted, because the deployed session-ingest sends none; once its named binding is live
 * everywhere, the unnamed case must be refused too.
 */
function assertSessionMetricsCaller(props: unknown): void {
  const caller = classifyBindingCaller(props, ['session-ingest']);
  if (caller === 'refused') {
    console.warn(JSON.stringify({ event: 'o11y.session_metrics.caller_refused' }));
    throw new Error('Session metrics caller is not allowed');
  }
  if (caller === 'unnamed' && !warnedUnnamedCaller) {
    warnedUnnamedCaller = true;
    console.warn(JSON.stringify({ event: 'o11y.session_metrics.unnamed_caller' }));
  }
}

export default class extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    return app.fetch(request, this.env, this.ctx);
  }

  async scheduled(controller: ScheduledController): Promise<void> {
    // Product signals run beside alerting and never throw, so neither job can
    // stop the other; an alerting failure still fails the cron afterwards.
    const signals = runScheduledSignals(this.env, controller.scheduledTime, { ctx: this.ctx });
    try {
      await runScheduledJobs(
        () => evaluateAlerts(this.env, this.ctx),
        () => summarizeInternalAuthCounter(this.env, this.ctx, controller.scheduledTime),
        () => evaluatePagesHealth(this.env, { ctx: this.ctx })
      );
    } finally {
      await signals;
    }
  }

  /** RPC method called by session-ingest via service binding. */
  async ingestSessionMetrics(params: SessionMetricsParamsInput): Promise<void> {
    assertSessionMetricsCaller(this.ctx.props);
    const parsed = SessionMetricsParamsSchema.parse(params);
    writeSessionMetricsDataPoint(parsed, this.env, promise => this.ctx.waitUntil(promise));
  }
}
