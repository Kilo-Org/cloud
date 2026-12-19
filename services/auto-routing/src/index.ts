import { Hono } from 'hono';
import {
  CUSTOM_ROUTER_ADMIN_DECIDE_PATH,
  CUSTOM_ROUTER_ADMIN_EVAL_CASE_PATH,
  CUSTOM_ROUTER_ADMIN_EVAL_PLAN_PATH,
  CUSTOM_ROUTER_ADMIN_EVAL_RESULT_PATH,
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
  adminDecideHandler,
  adminEvalCaseHandler,
  adminEvalPlanHandler,
  adminEvalResultHandler,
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

app.get('/admin/classifier-model', getClassifierModelHandler);
app.put('/admin/classifier-model', putClassifierModelHandler);
app.get('/admin/routing-mode', getRoutingModeHandler);
app.put('/admin/routing-mode', putRoutingModeHandler);
app.get('/admin/classifier-analytics', classifierAnalyticsHandler);

app.post('/decide', decideHandler);
app.post('/classify', classifyOnlyHandler);
app.post('/preview', draftPreviewHandler);

app.post(CUSTOM_ROUTER_ADMIN_DECIDE_PATH, adminDecideHandler);
app.post(CUSTOM_ROUTER_ADMIN_EVAL_PLAN_PATH, adminEvalPlanHandler);
app.post(CUSTOM_ROUTER_ADMIN_EVAL_CASE_PATH, adminEvalCaseHandler);
app.post(CUSTOM_ROUTER_ADMIN_EVAL_RESULT_PATH, adminEvalResultHandler);

app.post(CUSTOM_ROUTER_DECIDE_PATH, publicDecideHandler);
app.post(CUSTOM_ROUTER_EVAL_PLAN_PATH, evalPlanHandler);
app.post(CUSTOM_ROUTER_EVAL_CASE_PATH, evalCaseHandler);
app.post(CUSTOM_ROUTER_EVAL_RESULT_PATH, evalResultHandler);

app.notFound(createNotFoundHandler());
app.onError(createErrorHandler());

export default app;
