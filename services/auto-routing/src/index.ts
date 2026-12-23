import { Hono } from 'hono';
import {
  AUTO_ROUTING_ADMIN_CLASSIFIER_ANALYTICS_PATH,
  AUTO_ROUTING_ADMIN_CLASSIFIER_MODEL_PATH,
  AUTO_ROUTING_ADMIN_ROUTING_MODE_PATH,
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
import { classifyOnlyHandler } from './classify-only';
import { decideHandler, draftPreviewHandler } from './decide';
import type { HonoEnv } from './hono-env';
import {
  evalCaseHandler,
  evalPlanHandler,
  evalResultHandler,
  publicDecideHandler,
} from './public-routes';
import { autoRoutingProtectedResourceMetadata } from './uts-route';

export { AutoRoutingDecisionCacheDO } from './decision-cache';
export { AutoRoutingModeConfigDO } from './routing-mode';

export const app = new Hono<HonoEnv>();

// Advertise only the credential families currently configured; otherwise keep the existing guard.
app.use(RESOURCE_METADATA_PATH, async (c, next) => {
  const metadata =
    c.req.method === 'GET'
      ? await autoRoutingProtectedResourceMetadata(c.env, protectedResourceMetadata(c.env))
      : null;
  if (metadata !== null) return metadata;
  await next();
});

// Static liveness, ahead of the guard: it needs no credential and reads none.
app.get('/health', c => c.json({ status: 'ok', service: 'auto-routing' }));

// The guard governs the internal routes only; `/health` and the custom-router paths are public.
app.use('*', authMiddleware);

app.get(AUTO_ROUTING_ADMIN_CLASSIFIER_MODEL_PATH, getClassifierModelHandler);
app.put(AUTO_ROUTING_ADMIN_CLASSIFIER_MODEL_PATH, putClassifierModelHandler);
app.get(AUTO_ROUTING_ADMIN_ROUTING_MODE_PATH, getRoutingModeHandler);
app.put(AUTO_ROUTING_ADMIN_ROUTING_MODE_PATH, putRoutingModeHandler);
app.get(AUTO_ROUTING_ADMIN_CLASSIFIER_ANALYTICS_PATH, classifierAnalyticsHandler);

app.post('/decide', decideHandler);
app.post('/classify', classifyOnlyHandler);
app.post('/preview', draftPreviewHandler);

app.post(CUSTOM_ROUTER_DECIDE_PATH, publicDecideHandler);
app.post(CUSTOM_ROUTER_EVAL_PLAN_PATH, evalPlanHandler);
app.post(CUSTOM_ROUTER_EVAL_CASE_PATH, evalCaseHandler);
app.post(CUSTOM_ROUTER_EVAL_RESULT_PATH, evalResultHandler);

app.notFound(createNotFoundHandler());
app.onError(createErrorHandler());

export default app;
