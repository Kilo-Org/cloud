import {
  BENCHMARK_ALIAS_PROMOTION_PATH,
  BENCHMARK_CASE_ADMIT_PATH,
  CUSTOM_ROUTER_EVAL_CASE_PATH,
  CUSTOM_ROUTER_EVAL_PLAN_PATH,
  CUSTOM_ROUTER_EVAL_RESULT_PATH,
  CUSTOM_ROUTER_BLOCKED_MODELS_PATH,
  CUSTOM_ROUTER_EPOCH_PATH,
  CUSTOM_ROUTER_STATUS_PATH,
  CUSTOM_ROUTER_TABLE_PATH,
  CUSTOM_ROUTER_TABLE_VERSION_PATH,
  PAID_BENCHMARK_ADMIN_PATH,
  PAID_BENCHMARK_ADMIN_PAUSE_PATH,
  PAID_BENCHMARK_ADMIN_PROGRESS_PATH,
  PAID_BENCHMARK_ADMIN_ROUTING_TABLE_PATH,
  PAID_BENCHMARK_PATH,
  PLATFORM_MEASUREMENTS_PATH,
} from '@kilocode/auto-routing-contracts';
import {
  STS_AUTO_ROUTING_BENCHMARK_ADMIN_READ,
  STS_AUTO_ROUTING_BENCHMARK_ADMIN_WRITE,
  STS_AUTO_ROUTING_BENCHMARK_CASE_INFERENCE,
  STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL,
  STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ,
  LOCAL_STS_ISSUER,
  stsIssuerOf,
  StsEnvironmentSchema,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import { createVerifier, failureResponse, httpJwksSource, type Verifier } from '@kilocode/verify';
import { backendAuthMiddleware } from '@kilocode/worker-utils';
import { callerLabel, observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import type { Context, MiddlewareHandler } from 'hono';
import type { HonoEnv } from './hono-env';
import { readAutoRoutingBenchmarkSecret, requestContext } from './secrets';

/**
 * Which credentials the `/admin/*` routes accept (design 6.5, decision D59: the shared
 * `INTERNAL_API_SECRET` bearer moves to an STS service token with the `auto-routing-benchmark`
 * audience). The values and their meaning are o11y's (`services/o11y/src/admin-middleware.ts`):
 * - absent, empty or `legacy-only`: the shared secret only, exactly as before. No verifier is
 *   built and no key set is fetched;
 * - `legacy-and-sts`: the shared secret, or an STS token of the route's scope;
 * - `sts-only`: only an STS token; the shared secret is never read;
 * - `disabled`: every request in the selected family is refused.
 * `ADMIN_CREDENTIAL_ACCEPT` governs `/admin/*`; `CASE_ADMIT_CREDENTIAL_ACCEPT` and
 * `CLIENT_EVAL_CREDENTIAL_ACCEPT` independently govern their routes. Unset the selected switch
 * or set it to `legacy-only` to roll back.
 */
export const ADMIN_CREDENTIAL_ACCEPT_MODES = [
  'disabled',
  'legacy-only',
  'legacy-and-sts',
  'sts-only',
] as const;
export type AdminCredentialAcceptMode = (typeof ADMIN_CREDENTIAL_ACCEPT_MODES)[number];

type Acceptance = { legacy: boolean; sts: boolean };

const ACCEPTANCE: Readonly<Record<AdminCredentialAcceptMode, Acceptance>> = {
  disabled: { legacy: false, sts: false },
  'legacy-only': { legacy: true, sts: false },
  'legacy-and-sts': { legacy: true, sts: true },
  'sts-only': { legacy: false, sts: true },
};

function isAcceptMode(mode: string): mode is AdminCredentialAcceptMode {
  return Object.hasOwn(ACCEPTANCE, mode);
}

/** The credentials `mode` admits, or null when the value is outside the closed set. */
export function adminCredentialAcceptance(mode: string | undefined): Acceptance | null {
  if (mode === undefined || mode === '') return ACCEPTANCE['legacy-only'];
  return isAcceptMode(mode) ? ACCEPTANCE[mode] : null;
}

/** The STS audience of this Worker; all of its route scopes belong to it. */
export const AUTO_ROUTING_BENCHMARK_STS_AUDIENCE = STS_AUTO_ROUTING_BENCHMARK_ADMIN_READ.audience;

/** The counter's receiver label (`INTERNAL_CALLERS`). */
const RECEIVER = 'auto-routing-benchmark';

/**
 * The item-9 counter's one route label, as main writes it for the shared secret; an STS admission
 * uses the same label so saved queries keep matching (M149/M186).
 */
const COUNTER_ROUTE = 'admin_and_client';
const CASE_ADMIT_COUNTER_ROUTE = 'case_admit';

export type RouteFamily =
  | 'routingTablesRead'
  | 'adminRead'
  | 'adminWrite'
  | 'caseAdmit'
  | 'clientEval';

/**
 * One route family's STS contract: its one scope and the STS workloads that may call it. STS
 * policy grants the scope only to these workloads; the route repeats the check, so a policy change
 * alone never opens a route.
 */
export type RouteContract = { scope: string; workloads: readonly string[] };

export const ROUTE_CONTRACTS: Readonly<Record<RouteFamily, RouteContract>> = {
  /**
   * The routing tables the serving path reads: the auto-routing Worker (over its benchmark
   * binding), the AI gateway's model resolution and the web app's model lists and pool editor.
   */
  routingTablesRead: {
    scope: STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ.scope,
    workloads: ['ai-gateway', 'auto-routing', 'web'],
  },
  /** The web admin console and custom-router pages read configuration, runs and status. */
  adminRead: { scope: STS_AUTO_ROUTING_BENCHMARK_ADMIN_READ.scope, workloads: ['web'] },
  /** The same web pages, and the catalog alias sync, change configuration and start work. */
  adminWrite: { scope: STS_AUTO_ROUTING_BENCHMARK_ADMIN_WRITE.scope, workloads: ['web'] },
  caseAdmit: { scope: STS_AUTO_ROUTING_BENCHMARK_CASE_INFERENCE.scope, workloads: ['ai-gateway'] },
  clientEval: {
    scope: STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL.scope,
    workloads: ['auto-routing'],
  },
};

const CLIENT_EVAL_PATHS: readonly string[] = [
  CUSTOM_ROUTER_EVAL_PLAN_PATH,
  CUSTOM_ROUTER_EVAL_CASE_PATH,
  CUSTOM_ROUTER_EVAL_RESULT_PATH,
];

/**
 * Every STS-governed route, exactly as its handler registers it. A `:name` segment matches one
 * path segment.
 */
export const GOVERNED_ROUTES: readonly { method: string; path: string; family: RouteFamily }[] = [
  { method: 'GET', path: '/admin/routing-table', family: 'routingTablesRead' },
  { method: 'GET', path: '/admin/classifier-winner', family: 'routingTablesRead' },
  { method: 'POST', path: CUSTOM_ROUTER_TABLE_PATH, family: 'routingTablesRead' },
  { method: 'POST', path: CUSTOM_ROUTER_TABLE_VERSION_PATH, family: 'routingTablesRead' },
  { method: 'POST', path: CUSTOM_ROUTER_EPOCH_PATH, family: 'routingTablesRead' },

  { method: 'GET', path: '/admin/config', family: 'adminRead' },
  { method: 'GET', path: PLATFORM_MEASUREMENTS_PATH, family: 'adminRead' },
  { method: 'GET', path: '/admin/scheduler-config', family: 'adminRead' },
  { method: 'GET', path: '/admin/runs', family: 'adminRead' },
  { method: 'GET', path: '/admin/runs/:runId/summaries', family: 'adminRead' },
  { method: 'GET', path: '/admin/registry', family: 'adminRead' },
  { method: 'GET', path: PAID_BENCHMARK_ADMIN_PATH, family: 'adminRead' },
  { method: 'GET', path: PAID_BENCHMARK_ADMIN_PROGRESS_PATH, family: 'adminRead' },
  { method: 'POST', path: CUSTOM_ROUTER_STATUS_PATH, family: 'adminRead' },
  { method: 'POST', path: CUSTOM_ROUTER_BLOCKED_MODELS_PATH, family: 'adminRead' },
  { method: 'POST', path: PAID_BENCHMARK_ADMIN_ROUTING_TABLE_PATH, family: 'adminRead' },
  { method: 'POST', path: '/admin/profiles/status', family: 'adminRead' },
  { method: 'POST', path: '/admin/custom-routing-table', family: 'adminRead' },

  { method: 'PUT', path: '/admin/config', family: 'adminWrite' },
  { method: 'PUT', path: '/admin/scheduler-config', family: 'adminWrite' },
  { method: 'POST', path: '/admin/runs', family: 'adminWrite' },
  { method: 'POST', path: '/admin/runs/:runId/cancel', family: 'adminWrite' },
  { method: 'POST', path: '/admin/registry/refresh', family: 'adminWrite' },
  { method: 'POST', path: '/admin/registry/requeue', family: 'adminWrite' },
  { method: 'POST', path: '/admin/registry/remeasure-prompt-transport', family: 'adminWrite' },
  { method: 'POST', path: '/admin/debug-cli', family: 'adminWrite' },
  { method: 'POST', path: '/admin/profiles/register', family: 'adminWrite' },
  { method: 'POST', path: '/admin/profiles/subscriptions', family: 'adminWrite' },
  { method: 'POST', path: BENCHMARK_ALIAS_PROMOTION_PATH, family: 'adminWrite' },
  { method: 'POST', path: PAID_BENCHMARK_ADMIN_PAUSE_PATH, family: 'adminWrite' },
  { method: 'POST', path: PAID_BENCHMARK_PATH, family: 'adminWrite' },
  { method: 'POST', path: BENCHMARK_CASE_ADMIT_PATH, family: 'caseAdmit' },
  ...CLIENT_EVAL_PATHS.map(path => ({ method: 'POST', path, family: 'clientEval' as const })),
];

/** Hono's `:name` rule: a pattern segment starting with `:` matches one non-empty segment. */
function matchesRoutePath(pattern: string, path: string): boolean {
  const expected = pattern.split('/');
  const actual = path.split('/');
  return (
    expected.length === actual.length &&
    expected.every((segment, index) =>
      segment.startsWith(':') ? actual[index] !== '' : segment === actual[index]
    )
  );
}

/** The family of a request, or null; HEAD reaches the GET handler. */
export function routeFamily(method: string, path: string): RouteFamily | null {
  const routeMethod = method === 'HEAD' ? 'GET' : method;
  const route = GOVERNED_ROUTES.find(
    r => r.method === routeMethod && matchesRoutePath(r.path, path)
  );
  return route?.family ?? null;
}

/**
 * This Worker's origin in each STS environment: the RFC 9728 `resource` and the base of the
 * challenge's metadata URL. Fixed here, never read from the request (the auto-routing Worker's
 * binding calls name another host). There is no staging deployment, so staging names the local
 * Worker, on loopback.
 */
const RESOURCE_ORIGINS: Readonly<Partial<Record<StsEnvironment, string>>> = {
  production: 'https://auto-routing-benchmark.kiloapps.io',
};

/** The local run's origin: `wrangler dev` on its fixed port, never a deployment. */
const LOCAL_ORIGIN = 'http://localhost:8814';

/** RFC 9728 protected-resource metadata path; every STS 401 challenge names it. */
export const RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';

/**
 * The deployment settings this guard reads, only from the Worker's own configuration:
 * Each route family selects its accept mode independently. STS tokens must carry the
 * environment configured in `STS_ENVIRONMENT`.
 */
export type AdminCredentialEnv = {
  ADMIN_CREDENTIAL_ACCEPT?: string;
  CASE_ADMIT_CREDENTIAL_ACCEPT?: string;
  CLIENT_EVAL_CREDENTIAL_ACCEPT?: string;
  STS_ENVIRONMENT?: string;
  /** This deployment's STS issuer; absent, `STS_ISSUERS` of the environment. */
  STS_ISSUER?: string;
};

type StsRouteConfig = { environment: StsEnvironment; issuer: string; origin: string };

function stsRouteConfig(env: AdminCredentialEnv): StsRouteConfig | { error: string } {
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
 * only while at least one switch admits STS and its environment is configured; otherwise null.
 */
export function protectedResourceMetadata(env: Env & AdminCredentialEnv): Response | null {
  const adminSts = adminCredentialAcceptance(env.ADMIN_CREDENTIAL_ACCEPT)?.sts === true;
  const caseSts =
    env.STS_ENVIRONMENT === 'production' &&
    adminCredentialAcceptance(env.CASE_ADMIT_CREDENTIAL_ACCEPT)?.sts === true;
  const evalSts = adminCredentialAcceptance(env.CLIENT_EVAL_CREDENTIAL_ACCEPT)?.sts === true;
  if (!adminSts && !caseSts && !evalSts) return null;
  const config = stsRouteConfig(env);
  if ('error' in config) return null;
  return Response.json(
    {
      resource: config.origin,
      authorization_servers: [config.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: Object.entries(ROUTE_CONTRACTS)
        .filter(([family]) => {
          if (family === 'caseAdmit') return caseSts;
          if (family === 'clientEval') return evalSts;
          return adminSts;
        })
        .map(([, contract]) => contract.scope),
    },
    { headers: { 'cache-control': 'public, max-age=300' } }
  );
}

/** A compact JWS bearer, the only form an STS token takes (usage-ingest's `JWS_BEARER`). */
const JWS_BEARER = /^Bearer +[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+ *$/i;

const NO_STORE = { 'cache-control': 'no-store' };

function unauthorized(c: Context<HonoEnv>): Response {
  return c.json({ error: 'Unauthorized' }, 401);
}

function misconfigured(reason: string): Response {
  console.error(
    JSON.stringify({ event: 'auto_routing_benchmark_admin_auth_misconfigured', reason })
  );
  return Response.json({ error: 'server_misconfigured' }, { status: 500, headers: NO_STORE });
}

function refusedLog(family: RouteFamily | null, status: number, reason: string): void {
  // Never the credential: the route family and its scope, the status and the rule only.
  const scope = family === null ? null : ROUTE_CONTRACTS[family].scope;
  console.warn(
    JSON.stringify({ event: 'auto_routing_benchmark_sts_refused', family, scope, status, reason })
  );
}

/** Preserve the case-admit route's exact legacy bearer check and refusal. */
const legacyCaseAdmit: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const authorization = c.req.header('Authorization');
  const secret = await readAutoRoutingBenchmarkSecret(
    c.env,
    'INTERNAL_API_SECRET',
    requestContext(c)
  );
  const prefix = 'Bearer ';
  const presented = authorization?.startsWith(prefix) ? authorization.slice(prefix.length) : '';
  if (presented.length > 0 && presented.length <= 512) {
    const encoder = new TextEncoder();
    const [a, b] = await Promise.all([
      crypto.subtle.digest('SHA-256', encoder.encode(presented)),
      crypto.subtle.digest('SHA-256', encoder.encode(secret)),
    ]);
    const left = new Uint8Array(a);
    const right = new Uint8Array(b);
    let mismatch = 0;
    for (let index = 0; index < left.length; index += 1) mismatch |= left[index] ^ right[index];
    if (mismatch === 0 && presented.length === secret.length) {
      observeInternalAuth(RECEIVER, CASE_ADMIT_COUNTER_ROUTE, 'legacy_shared_secret');
      return next();
    }
  }
  return Response.json(
    { error: { code: 'unauthorized', message: 'Not authorized.' } },
    { status: 401 }
  );
};

/**
 * The guard for benchmark admin, client and case-admit routes. Create it at module scope: one
 * verifier per environment, built on the first STS request, serves the isolate.
 */
export function createAuthMiddleware(): MiddlewareHandler<HonoEnv> {
  // The shared-secret check, unchanged: `Authorization: Bearer <INTERNAL_API_SECRET>`.
  const legacy = backendAuthMiddleware<HonoEnv>(
    c => readAutoRoutingBenchmarkSecret(c.env, 'INTERNAL_API_SECRET', requestContext(c)),
    { receiver: RECEIVER, route: COUNTER_ROUTE }
  );
  const verifiers = new Map<string, Verifier<false>>();

  function verifierFor({ environment, issuer, origin }: StsRouteConfig): Verifier<false> {
    const key = `${environment}|${issuer}`;
    const held = verifiers.get(key);
    if (held !== undefined) return held;
    // The key set comes from the issuer's own origin: STS exposes only `SecretsBroker` to other
    // Workers over a binding, which serves no key set.
    const verifier = createVerifier({
      audience: AUTO_ROUTING_BENCHMARK_STS_AUDIENCE,
      environment,
      resourceMetadataUrl: `${origin}${RESOURCE_METADATA_PATH}`,
      // The default registry, `STS_SCOPE_REGISTRY`, lists this Worker's route scopes.
      sts: { issuer, jwks: httpJwksSource(issuer) },
    });
    verifiers.set(key, verifier);
    return verifier;
  }

  /**
   * The shared-secret attempt. `legacyCheck` owns the exact, constant-time comparison and its
   * counter row. Its refusal response is kept for a legacy-shaped request, so a miss never reads
   * the secret twice; a failing read is reported, not thrown, so a compact STS bearer can still be
   * verified.
   */
  type SharedSecretAttempt =
    | { outcome: 'admitted' }
    | { outcome: 'refused'; refusal: Response | undefined }
    | { outcome: 'unavailable'; error: unknown };

  async function attemptSharedSecret(
    c: Context<HonoEnv, string>,
    legacyCheck: MiddlewareHandler<HonoEnv>
  ): Promise<SharedSecretAttempt> {
    try {
      let admittedBySecret = false;
      const refusal =
        (await legacyCheck(c, async () => {
          admittedBySecret = true;
        })) ?? undefined;
      return admittedBySecret ? { outcome: 'admitted' } : { outcome: 'refused', refusal };
    } catch (error) {
      return { outcome: 'unavailable', error };
    }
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
    const route = family === 'caseAdmit' ? CASE_ADMIT_COUNTER_ROUTE : COUNTER_ROUTE;
    observeInternalAuth(RECEIVER, route, 'sts', callerLabel(workload));
    return null;
  }

  return async (c, next) => {
    const method = c.req.method;
    const path = c.req.path;
    const caseAdmit = method === 'POST' && path === BENCHMARK_CASE_ADMIT_PATH;
    const clientEval = method === 'POST' && CLIENT_EVAL_PATHS.includes(path);
    if (!caseAdmit && !clientEval && !path.startsWith('/admin/')) return legacy(c, next);
    const legacyCheck = caseAdmit ? legacyCaseAdmit : legacy;
    const env: Env & AdminCredentialEnv = c.env;
    const acceptance = adminCredentialAcceptance(
      caseAdmit
        ? env.CASE_ADMIT_CREDENTIAL_ACCEPT
        : clientEval
          ? env.CLIENT_EVAL_CREDENTIAL_ACCEPT
          : env.ADMIN_CREDENTIAL_ACCEPT
    );
    if (acceptance === null) return misconfigured('accept_mode');
    // The default: exactly the shared-secret path. No verifier, key set or new header read.
    if (acceptance.legacy && !acceptance.sts) return legacyCheck(c, next);
    if (!acceptance.legacy && !acceptance.sts) return unauthorized(c);

    const authorization = c.req.header('Authorization') ?? null;
    const stsShaped = authorization !== null && JWS_BEARER.test(authorization);
    // Under `legacy-and-sts`, compare the presented bearer with the configured shared secret
    // first, exactly as every mode did before the switch: a secret may contain a comma or have a
    // compact-JWS shape, and both worked before. Only a non-matching bearer is classified.
    if (acceptance.legacy) {
      const attempt = await attemptSharedSecret(c, legacyCheck);
      if (attempt.outcome === 'admitted') return next();
      // A failing read keeps the failure for a legacy-shaped bearer; a compact JWS bearer is
      // verified by STS instead of failing before its own check.
      if (attempt.outcome === 'unavailable' && !stsShaped) throw attempt.error;
      // A legacy-shaped request with one credential keeps the legacy check's own refusal body,
      // without a second read.
      if (!stsShaped && !authorization?.includes(',')) {
        const refusal = attempt.outcome === 'refused' ? attempt.refusal : undefined;
        return refusal ?? unauthorized(c);
      }
    }
    // Both credentials travel in `Authorization`, so a request carries two only as a repeated or
    // comma-joined header. Answer neither, so no request is decided by the weaker one. The check
    // is common to both STS modes; in dual mode it runs after the exact legacy comparison had its
    // chance.
    if (authorization?.includes(',')) {
      refusedLog(routeFamily(method, path), 400, 'mixed_credentials');
      return Response.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE });
    }
    // Under `legacy-and-sts`, a bearer that is not a compact JWS was answered above.

    const family = routeFamily(method, path);
    if (family === null) {
      refusedLog(null, 401, 'no_route_scope');
      return unauthorized(c);
    }
    const config = stsRouteConfig(env);
    if ('error' in config) return misconfigured(config.error);
    if (caseAdmit && config.environment !== 'production') {
      return misconfigured('case_admit_sts_environment');
    }
    return (await stsCheck(c, family, config, authorization)) ?? (await next());
  };
}

export const authMiddleware = createAuthMiddleware();
