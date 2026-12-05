import {
  STS_AI_ATTRIBUTION_ADMIN_READ,
  STS_AI_ATTRIBUTION_ADMIN_WRITE,
} from '@kilocode/sts-contracts';
import {
  createInternalServiceReceiver,
  type InternalReceiverEnv,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';

/*
 * The credential switch of the `/admin/*` routes (design 6.5, the pattern of o11y's
 * `ADMIN_CREDENTIAL_ACCEPT`). It is a dedicated production-only selector, not the shared
 * `INTERNAL_CREDENTIAL_ACCEPT`: the deployment sets `AI_ATTRIBUTION_ADMIN_CREDENTIAL_ACCEPT`, and
 * an absent value stays `legacy-only`. The values are the shared receiver's closed set:
 * - absent, empty or `legacy-only`: `X-Admin-Secret`, exactly as before, with no verifier built;
 * - `legacy-and-sts`: a request with `Authorization` must carry a valid STS token, one without it
 *   runs the legacy check;
 * - `sts-only`: only an STS token; the legacy header is never read;
 * - `disabled`: every request is refused.
 * A refused STS token is never retried as the legacy secret.
 */
/** The STS audience of this Worker; both admin scopes belong to it. */
export const AI_ATTRIBUTION_STS_AUDIENCE = STS_AI_ATTRIBUTION_ADMIN_READ.audience;

/** The header the legacy check reads, so a request carrying both credentials is refused. */
export const ADMIN_SECRET_HEADER = 'X-Admin-Secret';

/**
 * Every `/admin/*` route the Worker serves: the four GETs take the read scope, the DELETE the
 * write scope. The web app's AI attribution debug page calls `GET /admin/attribution-events`,
 * `GET /admin/debug-data` and `DELETE /admin/attribution/{id}`
 * (`apps/web/src/lib/ai-attribution-service.ts`); `GET /admin/health` and `GET /admin/attributions`
 * take the same read contract.
 */
export const ADMIN_READ_ROUTE: InternalRouteContract = {
  label: 'admin-read',
  scope: STS_AI_ATTRIBUTION_ADMIN_READ.scope,
  workloads: ['web'],
  legacyHeader: ADMIN_SECRET_HEADER,
};

export const ADMIN_WRITE_ROUTE: InternalRouteContract = {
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

/** The STS contract of one admin request, or null when the route has none. */
export function adminRouteFor(method: string, pathname: string): InternalRouteContract | null {
  if (method === 'GET' && Object.hasOwn(ADMIN_READ_PATHS, pathname)) return ADMIN_READ_ROUTE;
  if (method === 'DELETE' && ADMIN_WRITE_PATH.test(pathname)) return ADMIN_WRITE_ROUTE;
  return null;
}

export const adminReceiver = createInternalServiceReceiver({
  receiver: 'ai-attribution',
  audience: AI_ATTRIBUTION_STS_AUDIENCE,
  routes: [ADMIN_READ_ROUTE, ADMIN_WRITE_ROUTE],
});

/** The deployment settings this Worker reads; only the selector is its own name. */
export type AdminCredentialEnv = Pick<Env, 'ENVIRONMENT'> & {
  AI_ATTRIBUTION_ADMIN_CREDENTIAL_ACCEPT?: string;
  STS_ENVIRONMENT?: string;
  STS_RESOURCE_ORIGIN?: string;
};

/** Maps this Worker's selector and STS settings onto the shared receiver's configuration. */
export function adminReceiverEnv(env: AdminCredentialEnv): InternalReceiverEnv {
  return {
    INTERNAL_CREDENTIAL_ACCEPT: env.AI_ATTRIBUTION_ADMIN_CREDENTIAL_ACCEPT,
    STS_ENVIRONMENT:
      env.ENVIRONMENT === 'production' && env.STS_ENVIRONMENT === 'production'
        ? 'production'
        : undefined,
    STS_RESOURCE_ORIGIN: env.STS_RESOURCE_ORIGIN,
  };
}
