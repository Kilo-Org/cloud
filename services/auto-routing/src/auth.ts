import {
  STS_AUTO_ROUTING_ADMIN_READ,
  STS_AUTO_ROUTING_ADMIN_WRITE,
  STS_AUTO_ROUTING_DECIDE,
  LOCAL_STS_ISSUER,
  stsIssuerOf,
  StsEnvironmentSchema,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import { createVerifier, failureResponse, httpJwksSource, type Verifier } from '@kilocode/verify';
import { backendAuthMiddleware } from '@kilocode/worker-utils';
import { callerLabel, observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import type { Context, MiddlewareHandler, Next } from 'hono';
import type { HonoEnv } from './hono-env';
import { readAutoRoutingSecret, requestContext } from './secrets';
import { secretsComparison } from './secrets-compare';

/**
 * The credential of the internal routes (`/admin/*` and `POST /decide`) (design 6.5, decision
 * D59: the shared `INTERNAL_API_SECRET` bearer moved to an STS service token with the
 * `auto-routing` audience, which is now these routes' only credential). Other paths (`/health`)
 * keep the shared secret.
 */

/** The STS audience of this Worker; all three auto-routing scopes belong to it. */
export const AUTO_ROUTING_STS_AUDIENCE = STS_AUTO_ROUTING_DECIDE.audience;

/** The counter's receiver label (`INTERNAL_CALLERS`). */
const RECEIVER = 'auto-routing';

/**
 * The item-9 counter's route label, as main writes it for the shared secret; an STS admission
 * uses the same label so saved queries keep matching (M149/M186).
 */
function counterRoute(path: string): string {
  return path.startsWith('/admin/') ? 'admin' : 'decide';
}

export type RouteFamily = 'adminRead' | 'adminWrite' | 'decide';

/**
 * One route family's STS contract: its one scope and the STS workloads that may call it. STS
 * policy grants the scope only to these workloads; the route repeats the check, so a policy change
 * alone never opens a route.
 */
export type RouteContract = { scope: string; workloads: readonly string[] };

export const ROUTE_CONTRACTS: Readonly<Record<RouteFamily, RouteContract>> = {
  /** The web admin pages and the web routing-mode API read the classifier and routing settings. */
  adminRead: { scope: STS_AUTO_ROUTING_ADMIN_READ.scope, workloads: ['web'] },
  /** The same web routes change them. */
  adminWrite: { scope: STS_AUTO_ROUTING_ADMIN_WRITE.scope, workloads: ['web'] },
  /** The AI gateway's LLM proxy asks for a routing decision. */
  decide: { scope: STS_AUTO_ROUTING_DECIDE.scope, workloads: ['ai-gateway'] },
};

/** Every route this guard governs, method and path exactly as `src/index.ts` registers them. */
export const GOVERNED_ROUTES: readonly { method: string; path: string; family: RouteFamily }[] = [
  { method: 'GET', path: '/admin/classifier-model', family: 'adminRead' },
  { method: 'PUT', path: '/admin/classifier-model', family: 'adminWrite' },
  { method: 'GET', path: '/admin/routing-mode', family: 'adminRead' },
  { method: 'PUT', path: '/admin/routing-mode', family: 'adminWrite' },
  { method: 'GET', path: '/admin/classifier-analytics', family: 'adminRead' },
  { method: 'POST', path: '/decide', family: 'decide' },
];

/** The family of a request, or null; HEAD reaches the GET handler. */
export function routeFamily(method: string, path: string): RouteFamily | null {
  const routeMethod = method === 'HEAD' ? 'GET' : method;
  const route = GOVERNED_ROUTES.find(r => r.method === routeMethod && r.path === path);
  return route?.family ?? null;
}

/**
 * This Worker's origin in each STS environment: the RFC 9728 `resource` and the base of the
 * challenge's metadata URL. Fixed here, never read from the request. auto-routing has no staging
 * deployment, so staging names the local Worker, on loopback.
 */
const RESOURCE_ORIGINS: Readonly<Partial<Record<StsEnvironment, string>>> = {
  production: 'https://auto-routing.kiloapps.io',
};

/** The local run's origin: `wrangler dev` on its fixed port, never a deployment. */
const LOCAL_ORIGIN = 'http://localhost:8810';

/** RFC 9728 protected-resource metadata path; every STS 401 challenge names it. */
export const RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';

/**
 * The deployment settings this guard reads, only from the Worker's own configuration:
 * `STS_ENVIRONMENT`, the one `env` claim and issuer STS tokens must carry.
 */
export type InternalCredentialEnv = {
  STS_ENVIRONMENT?: string;
  /** This deployment's STS issuer; absent, `STS_ISSUERS` of the environment. */
  STS_ISSUER?: string;
};

type StsRouteConfig = { environment: StsEnvironment; issuer: string; origin: string };

function stsRouteConfig(env: InternalCredentialEnv): StsRouteConfig | { error: string } {
  const environment = StsEnvironmentSchema.safeParse(env.STS_ENVIRONMENT);
  if (!environment.success) return { error: 'sts_environment' };
  const issuer = stsIssuerOf(environment.data, env.STS_ISSUER);
  if (issuer === null) return { error: 'sts_issuer' };
  const origin = issuer === LOCAL_STS_ISSUER ? LOCAL_ORIGIN : RESOURCE_ORIGINS[environment.data];
  if (origin === undefined) return { error: 'resource_origin' };
  return { environment: environment.data, issuer, origin };
}

/**
 * `GET /.well-known/oauth-protected-resource` (RFC 9728): the metadata the STS challenge names,
 * from configuration and code only; null when the STS environment is not configured.
 */
export function protectedResourceMetadata(env: Env & InternalCredentialEnv): Response | null {
  const config = stsRouteConfig(env);
  if ('error' in config) return null;
  return Response.json(
    {
      resource: config.origin,
      authorization_servers: [config.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: Object.values(ROUTE_CONTRACTS).map(contract => contract.scope),
    },
    { headers: { 'cache-control': 'public, max-age=300' } }
  );
}

const NO_STORE = { 'cache-control': 'no-store' };

function unauthorized(c: Context<HonoEnv>): Response {
  return c.json({ error: 'Unauthorized' }, 401);
}

function misconfigured(reason: string): Response {
  console.error(JSON.stringify({ event: 'auto_routing_internal_auth_misconfigured', reason }));
  return Response.json({ error: 'server_misconfigured' }, { status: 500, headers: NO_STORE });
}

function refusedLog(family: RouteFamily | null, status: number, reason: string): void {
  // Never the credential: the route family and its scope, the status and the rule only.
  const scope = family === null ? null : ROUTE_CONTRACTS[family].scope;
  console.warn(
    JSON.stringify({ event: 'auto_routing_sts_refused', family, scope, status, reason })
  );
}

/**
 * The internal-route guard. Create it at module scope: it holds one STS verifier per environment,
 * built on the first STS request, so its key set serves every later request of the isolate.
 */
export function createAuthMiddleware(): MiddlewareHandler<HonoEnv> {
  // The shared-secret check, unchanged: `Authorization: Bearer <INTERNAL_API_SECRET>`.
  const legacy = backendAuthMiddleware<HonoEnv>(
    c => readAutoRoutingSecret(c.env, 'INTERNAL_API_SECRET', requestContext(c)),
    // The guard covers the admin pages and the decision route.
    { receiver: RECEIVER, route: c => counterRoute(c.req.path) }
  );

  // Only an admitted request to a registered route family can trigger the comparison. Start it
  // after the handler produces the response, and don't wait for it. The /health path uses the
  // unwrapped guard; an unregistered path keeps its admission and response and starts nothing.
  async function admitted(c: Context<HonoEnv>, next: Next): Promise<void> {
    await next();
    if (routeFamily(c.req.method, c.req.path) === null) return;
    secretsComparison.admitted(c.env, () => requestContext(c));
  }

  const verifiers = new Map<string, Verifier<false>>();

  function verifierFor({ environment, issuer, origin }: StsRouteConfig): Verifier<false> {
    const key = `${environment}|${issuer}`;
    const held = verifiers.get(key);
    if (held !== undefined) return held;
    // The key set comes from the issuer's own origin: STS exposes only `SecretsBroker` to other
    // Workers over a binding, which serves no key set.
    const verifier = createVerifier({
      audience: AUTO_ROUTING_STS_AUDIENCE,
      environment,
      resourceMetadataUrl: `${origin}${RESOURCE_METADATA_PATH}`,
      // The default registry, `STS_SCOPE_REGISTRY`, where the three auto-routing scopes live.
      sts: { issuer, jwks: httpJwksSource(issuer) },
    });
    verifiers.set(key, verifier);
    return verifier;
  }

  /** The STS check alone; a refusal here is final and never reaches the shared secret. */
  async function stsCheck(
    c: Context<HonoEnv>,
    family: RouteFamily,
    config: StsRouteConfig,
    authorization: string | null
  ): Promise<Response | null> {
    const { scope, workloads } = ROUTE_CONTRACTS[family];
    const ctx = requestContext(c);
    const result = await verifierFor(config).verify(
      authorization,
      { issuer: 'sts', scope },
      { waitUntil: promise => (ctx ? ctx.waitUntil(promise) : void promise) }
    );
    if (!result.ok) {
      refusedLog(family, result.status, result.reason);
      return failureResponse(result);
    }
    const workload = result.caller.kind === 'service' ? result.caller.workload : null;
    if (workload === null || !workloads.includes(workload)) {
      refusedLog(family, 403, 'workload_not_allowed');
      return Response.json(
        { error: 'insufficient_scope', scope },
        {
          status: 403,
          headers: {
            ...NO_STORE,
            'www-authenticate': `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${config.origin}${RESOURCE_METADATA_PATH}"`,
          },
        }
      );
    }
    observeInternalAuth(RECEIVER, counterRoute(c.req.path), 'sts', callerLabel(workload));
    return null;
  }

  return async (c, next) => {
    // Paths outside the switch (`/health`) keep the shared secret.
    if (!c.req.path.startsWith('/admin/') && c.req.path !== '/decide') return legacy(c, next);
    const family = routeFamily(c.req.method, c.req.path);
    if (family === null) {
      refusedLog(null, 401, 'no_route_scope');
      return unauthorized(c);
    }
    const env: Env & InternalCredentialEnv = c.env;
    const config = stsRouteConfig(env);
    if ('error' in config) return misconfigured(config.error);
    const refused = await stsCheck(c, family, config, c.req.header('Authorization') ?? null);
    if (refused !== null) return refused;
    await admitted(c, next);
  };
}

export const authMiddleware = createAuthMiddleware();
