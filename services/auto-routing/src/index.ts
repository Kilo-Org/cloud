import { Hono } from 'hono';
import { except } from 'hono/combine';
import {
  CUSTOM_ROUTER_DECIDE_PATH,
  CUSTOM_ROUTER_EVAL_CASE_PATH,
  CUSTOM_ROUTER_EVAL_PLAN_PATH,
  CUSTOM_ROUTER_EVAL_RESULT_PATH,
} from '@kilocode/auto-routing-contracts';
import { createErrorHandler, createNotFoundHandler } from '@kilocode/worker-utils';
import { RESOURCE_METADATA_PATH, authMiddleware, protectedResourceMetadata } from './auth';
import { classifierAnalyticsHandler } from './admin-classifier-analytics';
import { getClassifierModelHandler, putClassifierModelHandler } from './admin-classifier-model';
import { getRoutingModeHandler, putRoutingModeHandler } from './admin-routing-mode';
import { decideHandler } from './decide';
import type { HonoEnv } from './hono-env';
import {
  evalCaseHandler,
  evalPlanHandler,
  evalResultHandler,
  publicDecideHandler,
} from './public-routes';
import {
  isWorkerExportSchedule,
  runWorkerExporter,
} from '../../../scripts/secrets-migration/batch-copy/worker-exporter.mjs';

export { AutoRoutingDecisionCacheDO } from './decision-cache';
export { AutoRoutingModeConfigDO } from './routing-mode';

export const app = new Hono<HonoEnv>();

// The RFC 9728 document the STS challenge names, public while the switch admits STS. Otherwise
// the request continues to the guard below, exactly as before this route existed.
app.use(RESOURCE_METADATA_PATH, async (c, next) => {
  const metadata = c.req.method === 'GET' ? protectedResourceMetadata(c.env) : null;
  if (metadata !== null) return metadata;
  await next();
});

// User-authenticated routes verify the caller's Kilo token; every other route is internal.
app.use(
  '*',
  except(
    [
      CUSTOM_ROUTER_DECIDE_PATH,
      CUSTOM_ROUTER_EVAL_PLAN_PATH,
      CUSTOM_ROUTER_EVAL_CASE_PATH,
      CUSTOM_ROUTER_EVAL_RESULT_PATH,
    ],
    authMiddleware
  )
);

app.get('/health', c => c.json({ status: 'ok', service: 'auto-routing' }));

app.get('/admin/classifier-model', getClassifierModelHandler);
app.put('/admin/classifier-model', putClassifierModelHandler);
app.get('/admin/routing-mode', getRoutingModeHandler);
app.put('/admin/routing-mode', putRoutingModeHandler);
app.get('/admin/classifier-analytics', classifierAnalyticsHandler);

app.post('/decide', decideHandler);

app.post(CUSTOM_ROUTER_DECIDE_PATH, publicDecideHandler);
app.post(CUSTOM_ROUTER_EVAL_PLAN_PATH, evalPlanHandler);
app.post(CUSTOM_ROUTER_EVAL_CASE_PATH, evalCaseHandler);
app.post(CUSTOM_ROUTER_EVAL_RESULT_PATH, evalResultHandler);

app.notFound(createNotFoundHandler());
app.onError(createErrorHandler());

export default Object.assign(app, {
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    if (isWorkerExportSchedule(controller)) {
      await runWorkerExporter(controller, env, 'auto-routing');
    }
  },
});
