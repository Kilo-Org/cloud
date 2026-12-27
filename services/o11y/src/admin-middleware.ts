import {
  O11Y_PRODUCTION_ORIGIN,
  o11yLocalOrigin,
  STS_O11Y_ALERTING_READ,
  STS_O11Y_ALERTING_WRITE,
  STS_O11Y_API_METRICS_WRITE,
  STS_SCOPE_WORKLOADS,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import { honoExecutionCtx } from '@kilocode/worker-utils/sts-sender';
import { observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import {
  createInternalServiceReceiver,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import type { MiddlewareHandler } from 'hono';

/**
 * The credential of the admin routes (design 6.5: the shared
 * `O11Y_KILO_GATEWAY_CLIENT_SECRET` in `X-O11Y-ADMIN-TOKEN` became an STS service token with the
 * `o11y` audience, which is now the routes' only credential).
 */

/** The STS audience of this Worker (design 6.5); all three o11y scopes belong to it. */
export const O11Y_STS_AUDIENCE = STS_O11Y_ALERTING_READ.audience;

const ADMIN_ROUTE_NAMES = ['apiMetricsWrite', 'alertingRead', 'alertingWrite'] as const;
export type AdminRoute = (typeof ADMIN_ROUTE_NAMES)[number];

/** One admin route family's STS contract: its one scope and the STS workloads that may call it. */
export type AdminRouteContract = { scope: string; workloads: readonly string[] };

/**
 * Each admin route family's STS contract. STS policy grants the scope only to these workloads;
 * the route repeats the check, so a policy change alone never opens a route to another caller.
 */
export const ADMIN_ROUTES: Readonly<Record<AdminRoute, AdminRouteContract>> = {
  /** `POST /ingest/api-metrics`: the AI gateway's request metrics (also sent by the web app). */
  apiMetricsWrite: {
    scope: STS_O11Y_API_METRICS_WRITE.scope,
    workloads: STS_SCOPE_WORKLOADS[STS_O11Y_API_METRICS_WRITE.scope],
  },
  /** `GET /alerting/{config,baseline,ttfb-config,ttfb-baseline}`: the web admin pages. */
  alertingRead: {
    scope: STS_O11Y_ALERTING_READ.scope,
    workloads: STS_SCOPE_WORKLOADS[STS_O11Y_ALERTING_READ.scope],
  },
  /** `PUT` and `DELETE /alerting/{config,ttfb-config}`: the web admin pages. */
  alertingWrite: {
    scope: STS_O11Y_ALERTING_WRITE.scope,
    workloads: STS_SCOPE_WORKLOADS[STS_O11Y_ALERTING_WRITE.scope],
  },
};

/** The observation label of each admin route family (design section 9.4, item 9). */
const ADMIN_ROUTE_LABELS: Readonly<Record<AdminRoute, string>> = {
  apiMetricsWrite: 'api_metrics_write',
  alertingRead: 'alerting_read',
  alertingWrite: 'alerting_write',
};

/**
 * This Worker's origin in each STS environment: the RFC 9728 `resource` and the base of the
 * challenge's metadata URL. Fixed here, never read from the request. o11y deploys only to
 * production, so development names the local Worker, on loopback.
 */
const RESOURCE_ORIGINS: Readonly<Partial<Record<StsEnvironment, string>>> = {
  production: O11Y_PRODUCTION_ORIGIN,
};

const LOCAL_ORIGIN = o11yLocalOrigin();

/** The receiver contract of one admin route family; the label is the observation label. */
function receiverRoute(route: AdminRoute): InternalRouteContract {
  return {
    label: ADMIN_ROUTE_LABELS[route],
    scope: ADMIN_ROUTES[route].scope,
    workloads: ADMIN_ROUTES[route].workloads,
  };
}

const RECEIVER_ROUTES: readonly InternalRouteContract[] = ADMIN_ROUTE_NAMES.map(receiverRoute);

/**
 * The STS workload verified for each admitted request. Request-scoped so concurrent requests
 * never overwrite each other's caller attribution.
 */
const verifiedStsWorkloads = new WeakMap<Request, string>();

/** The STS workload verified for `request`, or undefined when it was not admitted via STS. */
export function getVerifiedStsWorkload(request: Request): string | undefined {
  return verifiedStsWorkloads.get(request);
}

/**
 * The deployment settings the admin routes read, only from the Worker's own configuration:
 * `STS_ENVIRONMENT`, the one `env` claim and issuer STS tokens must carry.
 */
export type AdminCredentialEnv = {
  STS_ENVIRONMENT?: string;
  /** This deployment's STS issuer; absent, `STS_ISSUERS` of the environment. */
  STS_ISSUER?: string;
  /** The loopback origin set by the launcher for offset worktrees. */
  STS_RESOURCE_ORIGIN?: string;
};

function createReceiver() {
  return createInternalServiceReceiver({
    receiver: 'o11y',
    audience: O11Y_STS_AUDIENCE,
    routes: RECEIVER_ROUTES,
    resourceOrigins: RESOURCE_ORIGINS,
    localOrigin: LOCAL_ORIGIN,
  });
}

/** The receiver serving the metadata route; its verifier cache is never used there. */
const metadataReceiver = createReceiver();

/**
 * `GET /.well-known/oauth-protected-resource` (RFC 9728): the metadata the STS challenge names,
 * from configuration and code only; null when the STS environment is not configured, and the
 * route answers the Worker's ordinary 404. It lists this Worker's origin, its STS issuer and the
 * scopes of its admin routes.
 */
export function protectedResourceMetadata(env: Env & AdminCredentialEnv): Response | null {
  return metadataReceiver.stsProtectedResourceMetadata(env);
}

export type AdminAuth = {
  /** The middleware of one admin route family; a plain function, safe to destructure. */
  requireAdmin: (route: AdminRoute) => MiddlewareHandler<{ Bindings: Env }>;
};

/**
 * The admin-route guard. Create it at module scope: it holds one STS verifier per environment,
 * origin and issuer, built on the first STS request, so its key set serves every later request of
 * the isolate.
 */
export function createAdminAuth(): AdminAuth {
  const receiver = createReceiver();

  return {
    requireAdmin: route => {
      const contract = receiverRoute(route);
      return async (c, next) => {
        const env: Env & AdminCredentialEnv = c.env;
        const refusal = await receiver.admitSts(c.req.raw, env, contract, {
          waitUntil: promise => honoExecutionCtx(c)?.waitUntil(promise),
          onStsVerified: workload => {
            verifiedStsWorkloads.set(c.req.raw, workload);
            observeInternalAuth('o11y', contract.label, 'sts', workload);
          },
        });
        return refusal ?? (await next());
      };
    },
  };
}

/** The admin-route middleware of each route family, with this Worker's own configuration. */
export const { requireAdmin } = createAdminAuth();

export { RESOURCE_METADATA_PATH } from '@kilocode/worker-utils/internal-service-receiver';
