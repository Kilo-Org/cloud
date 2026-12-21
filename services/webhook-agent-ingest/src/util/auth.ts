/** STS authentication for the production control API. */
import { createMiddleware } from 'hono/factory';
import type { Context } from 'hono';
import { timingSafeEqual } from '@kilocode/encryption';
import { resError } from '@kilocode/worker-utils';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import {
  STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK,
  STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL,
} from '@kilocode/sts-contracts';
import {
  createInternalServiceReceiver,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import type { HonoContext } from '../index';
import { expectedSecret, secretUnavailableResponse } from '../secrets';
import { logger } from './logger';

export const internalApiMiddleware = createMiddleware<HonoContext>(async (c, next) => {
  // The /api/callbacks subtree authenticates with a scoped X-Callback-Token
  // (see routes/callbacks.ts via verifyCallbackToken), NOT the internal API key.
  // It is mounted under /api, so the `/api/*` matcher for this middleware would
  // otherwise 401 completion callbacks before they reach the token-validating
  // handler — orphaning the webhook request in `inprogress`. Exempt the subtree
  // here; every route under it self-authenticates. (c.req.path is the full
  // request path under Hono's app.route() mounting, verified for hono@4.12.18.)
  if (c.req.path.startsWith('/api/callbacks/')) {
    return next();
  }
  const refusal =
    c.env.ENVIRONMENT === 'development'
      ? await developmentRefusal(c)
      : await internalReceiver.admitSts(c.req.raw, c.env, API_ROUTE, {
          waitUntil: promise => c.executionCtx.waitUntil(promise),
        });
  if (refusal !== null) return refusal;

  await next();
});

/** `/api/*` but the callbacks: the web app's trigger routes, one scope, sent only by `web`. */
const API_ROUTE = {
  label: 'api',
  scope: STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL.scope,
  workloads: ['web'],
  legacyHeader: 'X-Internal-API-Key',
} as const satisfies InternalRouteContract;

const receiverConfig = {
  receiver: 'webhook-agent-ingest',
  audience: STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL.audience,
} as const;

export const internalReceiver = createInternalServiceReceiver({
  ...receiverConfig,
  routes: [API_ROUTE],
  resourceOrigins: { production: 'https://hooks.kilosessions.ai' },
  localOrigin: 'http://localhost:8793',
});

/**
 * The root metadata document's scopes: the internal API's, and the execution callback's alongside
 * it once the callback route admits STS. Both are protected resources of this Worker's origin.
 */
export const DISCOVERY_SCOPES = [
  API_ROUTE.scope,
  STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK.scope,
] as const;

async function developmentRefusal(c: Context<HonoContext>): Promise<Response | null> {
  const given = c.req.header(API_ROUTE.legacyHeader) ?? null;
  const expected = await expectedSecret(c.env, 'INTERNAL_API_SECRET', given);
  if (expected.status === 'refused') {
    return secretUnavailableResponse('internal-api', expected.reason);
  }
  if (expected.status === 'read' && !expected.secret) {
    logger.error('INTERNAL_API_SECRET not configured');
    return c.json(resError('Internal server error'), 500);
  }
  if (!given || expected.status !== 'read' || !timingSafeEqual(given, expected.secret)) {
    logger.warn('Internal API authentication failed', {
      error: given ? 'Invalid internal API key' : 'Missing internal API key',
      route: 'internal-api',
      secret: 'INTERNAL_API_SECRET',
      source: expected.source,
      reason: given ? 'invalid' : 'missing',
    });
    return c.json(resError('Unauthorized'), 401);
  }
  logger.info('Internal API request authenticated');
  observeInternalAuth(
    'webhook-agent-ingest',
    API_ROUTE.label,
    'legacy_shared_secret',
    callerLabel(c.req.header(INTERNAL_CALLER_HEADER) ?? null)
  );
  return null;
}
