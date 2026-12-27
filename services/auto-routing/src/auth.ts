import {
  AUTO_ROUTING_ADMIN_CLASSIFIER_ANALYTICS_PATH,
  AUTO_ROUTING_ADMIN_CLASSIFIER_MODEL_PATH,
  AUTO_ROUTING_ADMIN_ROUTING_MODE_PATH,
  AUTO_ROUTING_CLASSIFY_PATH,
  AUTO_ROUTING_DECIDE_PATH,
  AUTO_ROUTING_PREVIEW_PATH,
  AUTO_ROUTING_PRODUCTION_ORIGIN,
} from '@kilocode/auto-routing-contracts';
import {
  STS_AUTO_ROUTING_ADMIN_READ,
  STS_AUTO_ROUTING_ADMIN_WRITE,
  STS_AUTO_ROUTING_CLASSIFY,
  STS_AUTO_ROUTING_DECIDE,
  STS_SCOPE_WORKLOADS,
} from '@kilocode/sts-contracts';
import {
  createInternalServiceReceiver,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import type { MiddlewareHandler } from 'hono';
import type { HonoEnv } from './hono-env';
import { requestContext } from './secrets';

/**
 * The credential of the internal routes (`/admin/*`, `POST /decide`, `/preview` and `/classify`) (design 6.5, decision
 * D59: the shared `INTERNAL_API_SECRET` bearer moved to an STS service token with the
 * `auto-routing` audience, which is now these routes' only credential). Every other path is
 * public: `/health` liveness, the RFC 9728 metadata, the custom-router decide routes and the 404.
 */

/** The STS audience of this Worker; all four auto-routing scopes belong to it. */
export const AUTO_ROUTING_STS_AUDIENCE = STS_AUTO_ROUTING_DECIDE.audience;

/** The counter's receiver label (`INTERNAL_CALLERS`). */
const RECEIVER = 'auto-routing';

export type RouteFamily = 'adminRead' | 'adminWrite' | 'decide' | 'classify';

/**
 * One route family's STS contract: its one scope and the STS workloads that may call it. STS
 * policy grants the scope only to these workloads; the route repeats the check, so a policy change
 * alone never opens a route.
 */
export type RouteContract = { scope: string; workloads: readonly string[] };

export const ROUTE_CONTRACTS: Readonly<Record<RouteFamily, RouteContract>> = {
  /** The web admin pages and the web routing-mode API read the classifier and routing settings. */
  adminRead: {
    scope: STS_AUTO_ROUTING_ADMIN_READ.scope,
    workloads: STS_SCOPE_WORKLOADS[STS_AUTO_ROUTING_ADMIN_READ.scope],
  },
  /** The same web routes change them. */
  adminWrite: {
    scope: STS_AUTO_ROUTING_ADMIN_WRITE.scope,
    workloads: STS_SCOPE_WORKLOADS[STS_AUTO_ROUTING_ADMIN_WRITE.scope],
  },
  /** The AI gateway's LLM proxy asks for a routing decision. */
  decide: {
    scope: STS_AUTO_ROUTING_DECIDE.scope,
    workloads: STS_SCOPE_WORKLOADS[STS_AUTO_ROUTING_DECIDE.scope],
  },
  /** The AI gateway asks for a manual request classification; a decide token does not reach it. */
  classify: {
    scope: STS_AUTO_ROUTING_CLASSIFY.scope,
    workloads: STS_SCOPE_WORKLOADS[STS_AUTO_ROUTING_CLASSIFY.scope],
  },
};

/**
 * The receiver contract of each family. Both admin families keep the item-9 counter's `admin`
 * label, as main writes it for the shared secret, so saved queries keep matching.
 */
const RECEIVER_ROUTES = {
  adminRead: { ...ROUTE_CONTRACTS.adminRead, label: 'admin', legacyHeader: 'x-internal-api-key' },
  adminWrite: { ...ROUTE_CONTRACTS.adminWrite, label: 'admin', legacyHeader: 'x-internal-api-key' },
  decide: { ...ROUTE_CONTRACTS.decide, label: 'decide', legacyHeader: 'x-internal-api-key' },
  classify: { ...ROUTE_CONTRACTS.classify, label: 'classify', legacyHeader: 'x-internal-api-key' },
} as const satisfies Record<RouteFamily, InternalRouteContract>;

/** Every route this guard governs, method and path exactly as `src/index.ts` registers them. */
export const GOVERNED_ROUTES = [
  { method: 'GET', path: AUTO_ROUTING_ADMIN_CLASSIFIER_MODEL_PATH, family: 'adminRead' },
  { method: 'PUT', path: AUTO_ROUTING_ADMIN_CLASSIFIER_MODEL_PATH, family: 'adminWrite' },
  { method: 'GET', path: AUTO_ROUTING_ADMIN_ROUTING_MODE_PATH, family: 'adminRead' },
  { method: 'PUT', path: AUTO_ROUTING_ADMIN_ROUTING_MODE_PATH, family: 'adminWrite' },
  { method: 'GET', path: AUTO_ROUTING_ADMIN_CLASSIFIER_ANALYTICS_PATH, family: 'adminRead' },
  { method: 'POST', path: AUTO_ROUTING_DECIDE_PATH, family: 'decide' },
  { method: 'POST', path: AUTO_ROUTING_PREVIEW_PATH, family: 'decide' },
  { method: 'POST', path: AUTO_ROUTING_CLASSIFY_PATH, family: 'classify' },
] as const satisfies readonly { method: string; path: string; family: RouteFamily }[];

/** Stable `METHOD /path` key for each governed route, used to key handlers exhaustively. */
export type GovernedRouteKey = (typeof GOVERNED_ROUTES)[number] extends infer Route
  ? Route extends {
      readonly method: infer Method extends string;
      readonly path: infer Path extends string;
    }
    ? `${Method} ${Path}`
    : never
  : never;

/** The family of a request, or null; HEAD reaches the GET handler. */
export function routeFamily(method: string, path: string): RouteFamily | null {
  const routeMethod = method === 'HEAD' ? 'GET' : method;
  const route = GOVERNED_ROUTES.find(r => r.method === routeMethod && r.path === path);
  return route?.family ?? null;
}

/**
 * This Worker's origin in each STS environment: the RFC 9728 `resource` and the base of the
 * challenge's metadata URL. Fixed here, never read from the request. `development` names the
 * local Worker, on loopback.
 */
function createReceiver() {
  return createInternalServiceReceiver({
    receiver: RECEIVER,
    audience: AUTO_ROUTING_STS_AUDIENCE,
    routes: Object.values(RECEIVER_ROUTES),
    resourceOrigins: { production: AUTO_ROUTING_PRODUCTION_ORIGIN },
    localOrigin: 'http://localhost:8810',
  });
}

const metadataReceiver = createReceiver();

/** RFC 9728 protected-resource metadata path; every STS challenge names it. */
export const RESOURCE_METADATA_PATH = metadataReceiver.metadataPath;

/**
 * The deployment settings this receiver reads, only from the Worker's own configuration:
 * `STS_ENVIRONMENT`, the one `env` claim and issuer STS tokens must carry.
 */
export type InternalCredentialEnv = {
  STS_ENVIRONMENT?: string;
  /** This deployment's STS issuer; absent, `STS_ISSUERS` of the environment. */
  STS_ISSUER?: string;
};

/**
 * `GET /.well-known/oauth-protected-resource` (RFC 9728): the metadata the STS challenge names,
 * from configuration and code only; null when the STS environment is not configured.
 */
export function protectedResourceMetadata(env: Env & InternalCredentialEnv): Response | null {
  return metadataReceiver.stsProtectedResourceMetadata(env);
}

/**
 * The internal-route guard. Create it at module scope: it holds one STS verifier per environment,
 * built on the first STS request, so its key set serves every later request of the isolate. A
 * fresh guard (tests) builds its own key set.
 */
export function createAuthMiddleware(): MiddlewareHandler<HonoEnv> {
  const receiver = createReceiver();
  return async (c, next) => {
    // Everything the guard does not govern is public: `/health`, the RFC 9728 metadata, the
    // custom-router decide routes, and the 404 of an unmatched path. None reads a credential.
    const family = routeFamily(c.req.method, c.req.path);
    if (family === null) return next();
    const env: Env & InternalCredentialEnv = c.env;
    const ctx = requestContext(c);
    const refused = await receiver.admitSts(c.req.raw, env, RECEIVER_ROUTES[family], {
      waitUntil: promise => ctx?.waitUntil(promise),
    });
    if (refused !== null) return refused;
    await next();
  };
}

export const authMiddleware = createAuthMiddleware();
