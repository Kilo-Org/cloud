import type { Context, Handler, Hono } from 'hono';
import { matchedRoutes } from 'hono/route';
import {
  STS_AI_ATTRIBUTION_ADMIN_READ,
  STS_AI_ATTRIBUTION_ADMIN_WRITE,
  STS_SCOPE_WORKLOADS,
} from '@kilocode/sts-contracts';
import {
  createInternalServiceReceiver,
  type InternalReceiverEnv,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import type { HonoContext } from '../ai-attribution.worker';

/*
 * The credential of the `/admin/*` routes (design 6.5): every environment admits only the STS
 * `web` bearer via `admitSts` and never reads `X-Admin-Secret`. `STS_ENVIRONMENT` must match
 * `ENVIRONMENT` (`production` or `development`), otherwise the receiver fails closed.
 */
/** The STS audience of this Worker; both admin scopes belong to it. */
export const AI_ATTRIBUTION_STS_AUDIENCE = STS_AI_ATTRIBUTION_ADMIN_READ.audience;

/** The legacy header name, so a request carrying both credentials is refused with 400. */
export const ADMIN_SECRET_HEADER = 'X-Admin-Secret';

/**
 * Every `/admin/*` route the Worker serves: the four GETs take the read scope, while the DELETE
 * and the web tRPC tracking bridge take the write scope. The web app's AI attribution debug page
 * calls `GET /admin/attribution-events`, `GET /admin/debug-data`, and
 * `DELETE /admin/attribution/{id}` (`apps/web/src/lib/ai-attribution-service.ts`);
 * `GET /admin/health` and `GET /admin/attributions` take the same read contract, and
 * `POST /admin/attributions/track` takes the write contract.
 */
export const ADMIN_READ_ROUTE: InternalRouteContract = {
  label: 'admin-read',
  scope: STS_AI_ATTRIBUTION_ADMIN_READ.scope,
  workloads: STS_SCOPE_WORKLOADS[STS_AI_ATTRIBUTION_ADMIN_READ.scope],
  legacyHeader: ADMIN_SECRET_HEADER,
};

export const ADMIN_WRITE_ROUTE: InternalRouteContract = {
  label: 'admin-write',
  scope: STS_AI_ATTRIBUTION_ADMIN_WRITE.scope,
  workloads: STS_SCOPE_WORKLOADS[STS_AI_ATTRIBUTION_ADMIN_WRITE.scope],
  legacyHeader: ADMIN_SECRET_HEADER,
};

type AdminMethod = 'GET' | 'POST' | 'DELETE';

const adminRoutes = new Map<string, InternalRouteContract>();

/**
 * Registers an admin route on the Hono app and records its STS contract in the lookup table used
 * by `adminRouteFor`, so route registration and authorization cannot drift apart.
 */
export function registerAdminRoute<Path extends string>(
  app: Hono<HonoContext>,
  method: AdminMethod,
  path: Path,
  contract: InternalRouteContract,
  handler: Handler<HonoContext, Path>
): void {
  adminRoutes.set(`${method} ${path}`, contract);
  if (method === 'GET') app.get(path, handler);
  else if (method === 'POST') app.post(path, handler);
  else app.delete(path, handler);
}

export function adminGet<Path extends string>(
  app: Hono<HonoContext>,
  path: Path,
  handler: Handler<HonoContext, Path>
): void {
  registerAdminRoute(app, 'GET', path, ADMIN_READ_ROUTE, handler);
}

export function adminPost<Path extends string>(
  app: Hono<HonoContext>,
  path: Path,
  handler: Handler<HonoContext, Path>
): void {
  registerAdminRoute(app, 'POST', path, ADMIN_WRITE_ROUTE, handler);
}

export function adminDelete<Path extends string>(
  app: Hono<HonoContext>,
  path: Path,
  handler: Handler<HonoContext, Path>
): void {
  registerAdminRoute(app, 'DELETE', path, ADMIN_WRITE_ROUTE, handler);
}

/** The STS contract of one admin request, or null when the route has none. */
export function adminRouteFor(c: Context): InternalRouteContract | null {
  const handler = matchedRoutes(c).at(-1);
  if (handler === undefined) return null;
  return adminRoutes.get(`${handler.method} ${handler.path}`) ?? null;
}

export const adminReceiver = createInternalServiceReceiver({
  receiver: 'ai-attribution',
  audience: AI_ATTRIBUTION_STS_AUDIENCE,
  routes: [ADMIN_READ_ROUTE, ADMIN_WRITE_ROUTE],
});

/** The deployment settings this Worker reads. */
export type AdminCredentialEnv = Pick<Env, 'ENVIRONMENT'> & {
  STS_ENVIRONMENT?: string;
  STS_ISSUER?: string;
  STS_RESOURCE_ORIGIN?: string;
};

/** Maps this Worker's environment and STS settings onto the shared receiver's configuration. */
export function adminReceiverEnv(env: AdminCredentialEnv): InternalReceiverEnv {
  const stsEnvironment =
    (env.ENVIRONMENT === 'production' && env.STS_ENVIRONMENT === 'production') ||
    (env.ENVIRONMENT === 'development' && env.STS_ENVIRONMENT === 'development')
      ? env.ENVIRONMENT
      : undefined;
  return {
    STS_ENVIRONMENT: stsEnvironment,
    STS_ISSUER: env.STS_ISSUER,
    STS_RESOURCE_ORIGIN: env.STS_RESOURCE_ORIGIN,
    WORKER_ENV: env.ENVIRONMENT,
  };
}
