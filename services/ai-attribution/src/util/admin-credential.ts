import {
  STS_AI_ATTRIBUTION_ADMIN_READ,
  STS_AI_ATTRIBUTION_ADMIN_WRITE,
} from '@kilocode/sts-contracts';
import {
  createInternalServiceReceiver,
  type InternalReceiverEnv,
  type LegacyInternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';

/*
 * The credential of the `/admin/*` routes (design 6.5). `ENVIRONMENT` fixes it: production admits
 * only the STS `web` bearer (`sts-only`) and never reads `X-Admin-Secret`, while every other
 * environment keeps the shared receiver's `legacy-only` default so local development can still
 * call the routes with the dev Secrets Store secret. A refused STS token is never retried as the
 * legacy secret.
 */
/** The STS audience of this Worker; both admin scopes belong to it. */
export const AI_ATTRIBUTION_STS_AUDIENCE = STS_AI_ATTRIBUTION_ADMIN_READ.audience;

/** The header the legacy check reads, so a request carrying both credentials is refused. */
export const ADMIN_SECRET_HEADER = 'X-Admin-Secret';

/**
 * Every `/admin/*` route the Worker serves: the four GETs take the read scope, while the DELETE
 * and the web tRPC tracking bridge take the write scope. The web app's AI attribution debug page
 * calls `GET /admin/attribution-events`, `GET /admin/debug-data`, and
 * `DELETE /admin/attribution/{id}` (`apps/web/src/lib/ai-attribution-service.ts`);
 * `GET /admin/health` and `GET /admin/attributions` take the same read contract, and
 * `POST /admin/attributions/track` takes the write contract.
 */
export const ADMIN_READ_ROUTE: LegacyInternalRouteContract = {
  label: 'admin-read',
  scope: STS_AI_ATTRIBUTION_ADMIN_READ.scope,
  workloads: ['web'],
  legacyHeader: ADMIN_SECRET_HEADER,
};

export const ADMIN_WRITE_ROUTE: LegacyInternalRouteContract = {
  label: 'admin-write',
  scope: STS_AI_ATTRIBUTION_ADMIN_WRITE.scope,
  workloads: ['web'],
  legacyHeader: ADMIN_SECRET_HEADER,
};

const ADMIN_READ_PATHS: Readonly<Record<string, true>> = {
  '/admin/health': true,
  '/admin/attributions': true,
  '/admin/attribution-events': true,
  '/admin/debug-data': true,
};

const ADMIN_WRITE_PATH = /^\/admin\/attribution\/[^/]+$/;
const ADMIN_TRACK_PATH = '/admin/attributions/track';

/** The STS contract of one admin request, or null when the route has none. */
export function adminRouteFor(
  method: string,
  pathname: string
): LegacyInternalRouteContract | null {
  if (method === 'GET' && Object.hasOwn(ADMIN_READ_PATHS, pathname)) return ADMIN_READ_ROUTE;
  if (method === 'DELETE' && ADMIN_WRITE_PATH.test(pathname)) return ADMIN_WRITE_ROUTE;
  if (method === 'POST' && pathname === ADMIN_TRACK_PATH) return ADMIN_WRITE_ROUTE;
  return null;
}

export const adminReceiver = createInternalServiceReceiver({
  receiver: 'ai-attribution',
  audience: AI_ATTRIBUTION_STS_AUDIENCE,
  routes: [ADMIN_READ_ROUTE, ADMIN_WRITE_ROUTE],
});

/** The deployment settings this Worker reads. */
export type AdminCredentialEnv = Pick<Env, 'ENVIRONMENT'> & {
  STS_ENVIRONMENT?: string;
  STS_RESOURCE_ORIGIN?: string;
};

/** Maps this Worker's environment and STS settings onto the shared receiver's configuration. */
export function adminReceiverEnv(env: AdminCredentialEnv): InternalReceiverEnv {
  return {
    // Production admits only STS; everywhere else the receiver's `legacy-only` default keeps the
    // dev Secrets Store secret usable.
    INTERNAL_CREDENTIAL_ACCEPT: env.ENVIRONMENT === 'production' ? 'sts-only' : undefined,
    STS_ENVIRONMENT:
      env.ENVIRONMENT === 'production' && env.STS_ENVIRONMENT === 'production'
        ? 'production'
        : undefined,
    STS_RESOURCE_ORIGIN: env.STS_RESOURCE_ORIGIN,
  };
}
