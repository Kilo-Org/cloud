import {
  STS_O11Y_ALERTING_READ,
  STS_O11Y_ALERTING_WRITE,
  LOCAL_STS_ISSUER,
  stsIssuerOf,
  STS_O11Y_API_METRICS_WRITE,
  StsEnvironmentSchema,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import { createVerifier, failureResponse, httpJwksSource, type Verifier } from '@kilocode/verify';
import { callerLabel, observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import type { Context, MiddlewareHandler } from 'hono';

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
  apiMetricsWrite: { scope: STS_O11Y_API_METRICS_WRITE.scope, workloads: ['ai-gateway', 'web'] },
  /** `GET /alerting/{config,baseline,ttfb-config,ttfb-baseline}`: the web admin pages. */
  alertingRead: { scope: STS_O11Y_ALERTING_READ.scope, workloads: ['web'] },
  /** `PUT` and `DELETE /alerting/{config,ttfb-config}`: the web admin pages. */
  alertingWrite: { scope: STS_O11Y_ALERTING_WRITE.scope, workloads: ['web'] },
};

/** The observation label of each admin route family (design section 9.4, item 9). */
const ADMIN_ROUTE_LABELS: Readonly<Record<AdminRoute, string>> = {
  apiMetricsWrite: 'api_metrics_write',
  alertingRead: 'alerting_read',
  alertingWrite: 'alerting_write',
};

/**
 * This Worker's origin in each STS environment: the RFC 9728 `resource` and the base of the
 * challenge's metadata URL. Fixed here, never read from the request. o11y has no isolated staging
 * deployment, so staging names the local Worker, on loopback.
 */
const RESOURCE_ORIGINS: Readonly<Partial<Record<StsEnvironment, string>>> = {
  production: 'https://o11y.kiloapps.io',
};

const LOCAL_ORIGIN = 'http://localhost:8829';

/** RFC 9728 protected-resource metadata path; every STS 401 challenge names it. */
export const RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';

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

type StsRouteConfig = { environment: StsEnvironment; issuer: string; origin: string };

/**
 * The STS environment this deployment accepts tokens of and its fixed origin there, or the
 * configuration error. Configuration only: no request value, no I/O. The admin check and the
 * metadata route both read it, so the challenge never names a URL that answers 404.
 */
function stsRouteConfig(env: Env & AdminCredentialEnv): StsRouteConfig | { error: string } {
  const environment = StsEnvironmentSchema.safeParse(env.STS_ENVIRONMENT);
  if (!environment.success) return { error: 'sts_environment' };
  const issuer = stsIssuerOf(environment.data, env.STS_ISSUER);
  if (issuer === null) return { error: 'sts_issuer' };
  const origin =
    issuer === LOCAL_STS_ISSUER
      ? localResourceOrigin(env.STS_RESOURCE_ORIGIN ?? LOCAL_ORIGIN)
      : RESOURCE_ORIGINS[environment.data];
  if (origin === undefined) return { error: 'resource_origin' };
  return { environment: environment.data, issuer, origin };
}

function localResourceOrigin(origin: string): string | undefined {
  try {
    const url = new URL(origin);
    return url.protocol === 'http:' &&
      url.hostname === 'localhost' &&
      url.port &&
      url.origin === origin
      ? origin
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `GET /.well-known/oauth-protected-resource` (RFC 9728): the metadata the STS challenge names,
 * from configuration and code only; null when the STS environment is not configured, and the
 * route answers the Worker's ordinary 404. It lists this Worker's origin, its STS issuer and the
 * scopes of its admin routes.
 */
export function protectedResourceMetadata(env: Env & AdminCredentialEnv): Response | null {
  const config = stsRouteConfig(env);
  if ('error' in config) return null;
  return Response.json(
    {
      resource: config.origin,
      authorization_servers: [config.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: ADMIN_ROUTE_NAMES.map(route => ADMIN_ROUTES[route].scope),
    },
    { headers: { 'cache-control': 'public, max-age=300' } }
  );
}

const NO_STORE = { 'cache-control': 'no-store' };

function misconfigured(reason: string): Response {
  console.error(JSON.stringify({ event: 'o11y_admin_auth_misconfigured', reason }));
  return Response.json({ error: 'server_misconfigured' }, { status: 500, headers: NO_STORE });
}

function refusedLog(route: AdminRoute, status: number, reason: string): void {
  // Never the credential: the route family, the status and the rule only.
  console.warn(JSON.stringify({ event: 'o11y_admin_sts_refused', route, status, reason }));
}

export type AdminAuth = {
  /** The middleware of one admin route family; a plain function, safe to destructure. */
  requireAdmin: (route: AdminRoute) => MiddlewareHandler<{ Bindings: Env }>;
};

/**
 * The admin-route guard. Create it at module scope: it holds one STS verifier per environment,
 * built on the first STS request, so its key set serves every later request of the isolate.
 */
export function createAdminAuth(): AdminAuth {
  const verifiers = new Map<string, Verifier<false>>();

  function verifierFor({ environment, issuer, origin }: StsRouteConfig): Verifier<false> {
    const key = `${environment}|${issuer}`;
    const held = verifiers.get(key);
    if (held !== undefined) return held;
    // The key set comes from the issuer's own origin. A service binding cannot reach it: STS
    // exposes only `SecretsBroker` to other Workers, which serves no key set.
    const verifier = createVerifier({
      audience: O11Y_STS_AUDIENCE,
      environment,
      resourceMetadataUrl: `${origin}${RESOURCE_METADATA_PATH}`,
      // The registry is the default `STS_SCOPE_REGISTRY`, where the three o11y scopes live.
      sts: { issuer, jwks: httpJwksSource(issuer) },
    });
    verifiers.set(key, verifier);
    return verifier;
  }

  /**
   * The STS check; a refusal is final. A request without `Authorization` gets the bare 401
   * challenge.
   */
  async function stsCheck(
    c: Context<{ Bindings: Env }>,
    route: AdminRoute,
    config: StsRouteConfig
  ): Promise<Response | null> {
    const { origin } = config;
    const metadata = `resource_metadata="${origin}${RESOURCE_METADATA_PATH}"`;
    const authorization = c.req.header('Authorization') ?? null;
    const { scope, workloads } = ADMIN_ROUTES[route];
    const result = await verifierFor(config).verify(
      authorization,
      { issuer: 'sts', scope },
      { waitUntil: promise => c.executionCtx.waitUntil(promise) }
    );
    if (!result.ok) {
      refusedLog(route, result.status, result.reason);
      return failureResponse(result);
    }
    const workload = result.caller.kind === 'service' ? result.caller.workload : null;
    if (workload === null || !workloads.includes(workload)) {
      refusedLog(route, 403, 'workload_not_allowed');
      return Response.json(
        { error: 'insufficient_scope', scope },
        {
          status: 403,
          headers: {
            ...NO_STORE,
            'www-authenticate': `Bearer error="insufficient_scope", scope="${scope}", ${metadata}`,
          },
        }
      );
    }
    observeInternalAuth('o11y', ADMIN_ROUTE_LABELS[route], 'sts', callerLabel(workload));
    return null;
  }

  return {
    requireAdmin: route => {
      return async (c, next) => {
        const config = stsRouteConfig(c.env);
        if ('error' in config) return misconfigured(config.error);
        return (await stsCheck(c, route, config)) ?? (await next());
      };
    },
  };
}

/** The admin-route middleware of each route family, with this Worker's own configuration. */
export const { requireAdmin } = createAdminAuth();
