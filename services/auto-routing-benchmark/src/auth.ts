import {
  BENCHMARK_ALIAS_PROMOTION_PATH,
  BENCHMARK_CASE_ADMIT_PATH,
  CUSTOM_ROUTER_EVAL_CASE_PATH,
  CUSTOM_ROUTER_EVAL_PLAN_PATH,
  CUSTOM_ROUTER_EVAL_RESULT_PATH,
  CUSTOM_ROUTER_BLOCKED_MODELS_PATH,
  CUSTOM_ROUTER_EPOCH_PATH,
  CUSTOM_ROUTER_STATUS_BATCH_PATH,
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
} from '@kilocode/sts-contracts';
import {
  createInternalServiceReceiver,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import type { MiddlewareHandler } from 'hono';
import type { HonoEnv } from './hono-env';
import { requestContext } from './secrets';

/**
 * The credential of the STS-governed routes (`/admin/*`, `POST /internal/case-admit` and the
 * client-eval forwards) (design 6.5, decision D59: the shared `INTERNAL_API_SECRET` bearer moved
 * to an STS service token with the `auto-routing-benchmark` audience, which is now these routes'
 * only credential). Every other path is public or has its own guard: `/health` liveness, the
 * RFC 9728 metadata, the capability-guarded case-inference and container routes, and the 404.
 */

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

/** The receiver contract of each family, under the item-9 counter labels main already writes. */
const RECEIVER_ROUTES = {
  routingTablesRead: {
    ...ROUTE_CONTRACTS.routingTablesRead,
    label: COUNTER_ROUTE,
    legacyHeader: 'x-internal-api-key',
  },
  adminRead: {
    ...ROUTE_CONTRACTS.adminRead,
    label: COUNTER_ROUTE,
    legacyHeader: 'x-internal-api-key',
  },
  adminWrite: {
    ...ROUTE_CONTRACTS.adminWrite,
    label: COUNTER_ROUTE,
    legacyHeader: 'x-internal-api-key',
  },
  caseAdmit: {
    ...ROUTE_CONTRACTS.caseAdmit,
    label: CASE_ADMIT_COUNTER_ROUTE,
    legacyHeader: 'x-internal-api-key',
  },
  clientEval: {
    ...ROUTE_CONTRACTS.clientEval,
    label: COUNTER_ROUTE,
    legacyHeader: 'x-internal-api-key',
  },
} as const satisfies Record<RouteFamily, InternalRouteContract>;

/** One STS-governed route: its HTTP method, path, and the family that classifies it. */
export type GovernedRoute = { method: 'GET' | 'POST' | 'PUT'; path: string; family: RouteFamily };

/**
 * The canonical manifest of every STS-governed route. Each route registration and the auth
 * classifier read the same entry, so a registered `/admin/*`, case-admit, or client-eval route
 * cannot drift out of the auth table and be served unauthenticated. A `:name` segment matches
 * one path segment.
 */
export const GOVERNED_ROUTE_MANIFEST = {
  adminRoutingTable: { method: 'GET', path: '/admin/routing-table', family: 'routingTablesRead' },
  adminClassifierWinner: {
    method: 'GET',
    path: '/admin/classifier-winner',
    family: 'routingTablesRead',
  },
  customRouterTable: {
    method: 'POST',
    path: CUSTOM_ROUTER_TABLE_PATH,
    family: 'routingTablesRead',
  },
  customRouterTableVersion: {
    method: 'POST',
    path: CUSTOM_ROUTER_TABLE_VERSION_PATH,
    family: 'routingTablesRead',
  },
  customRouterEpoch: {
    method: 'POST',
    path: CUSTOM_ROUTER_EPOCH_PATH,
    family: 'routingTablesRead',
  },

  adminConfigGet: { method: 'GET', path: '/admin/config', family: 'adminRead' },
  platformMeasurements: { method: 'GET', path: PLATFORM_MEASUREMENTS_PATH, family: 'adminRead' },
  adminSchedulerConfigGet: { method: 'GET', path: '/admin/scheduler-config', family: 'adminRead' },
  adminRunsList: { method: 'GET', path: '/admin/runs', family: 'adminRead' },
  adminRunSummaries: { method: 'GET', path: '/admin/runs/:runId/summaries', family: 'adminRead' },
  adminRegistryGet: { method: 'GET', path: '/admin/registry', family: 'adminRead' },
  paidBenchmarkAdminList: { method: 'GET', path: PAID_BENCHMARK_ADMIN_PATH, family: 'adminRead' },
  paidBenchmarkAdminProgress: {
    method: 'GET',
    path: PAID_BENCHMARK_ADMIN_PROGRESS_PATH,
    family: 'adminRead',
  },
  customRouterStatus: { method: 'POST', path: CUSTOM_ROUTER_STATUS_PATH, family: 'adminRead' },
  customRouterStatusBatch: {
    method: 'POST',
    path: CUSTOM_ROUTER_STATUS_BATCH_PATH,
    family: 'adminRead',
  },
  customRouterBlockedModels: {
    method: 'POST',
    path: CUSTOM_ROUTER_BLOCKED_MODELS_PATH,
    family: 'adminRead',
  },
  paidBenchmarkAdminRoutingTable: {
    method: 'POST',
    path: PAID_BENCHMARK_ADMIN_ROUTING_TABLE_PATH,
    family: 'adminRead',
  },
  adminProfilesStatus: { method: 'POST', path: '/admin/profiles/status', family: 'adminRead' },
  adminCustomRoutingTable: {
    method: 'POST',
    path: '/admin/custom-routing-table',
    family: 'adminRead',
  },

  adminConfigPut: { method: 'PUT', path: '/admin/config', family: 'adminWrite' },
  adminSchedulerConfigPut: { method: 'PUT', path: '/admin/scheduler-config', family: 'adminWrite' },
  adminRunsStart: { method: 'POST', path: '/admin/runs', family: 'adminWrite' },
  adminRunCancel: { method: 'POST', path: '/admin/runs/:runId/cancel', family: 'adminWrite' },
  adminRegistryRefresh: { method: 'POST', path: '/admin/registry/refresh', family: 'adminWrite' },
  adminRegistryReadmit: { method: 'POST', path: '/admin/registry/readmit', family: 'adminWrite' },
  adminRegistryRequeue: { method: 'POST', path: '/admin/registry/requeue', family: 'adminWrite' },
  adminRegistryRequeueImmediate: {
    method: 'POST',
    path: '/admin/registry/requeue-immediate',
    family: 'adminWrite',
  },
  adminRegistryRemeasure: {
    method: 'POST',
    path: '/admin/registry/remeasure-prompt-transport',
    family: 'adminWrite',
  },
  adminDebugCli: { method: 'POST', path: '/admin/debug-cli', family: 'adminWrite' },
  adminProfilesRegister: { method: 'POST', path: '/admin/profiles/register', family: 'adminWrite' },
  adminProfilesSubscriptions: {
    method: 'POST',
    path: '/admin/profiles/subscriptions',
    family: 'adminWrite',
  },
  benchmarkAliasPromotion: {
    method: 'POST',
    path: BENCHMARK_ALIAS_PROMOTION_PATH,
    family: 'adminWrite',
  },
  paidBenchmarkAdminPause: {
    method: 'POST',
    path: PAID_BENCHMARK_ADMIN_PAUSE_PATH,
    family: 'adminWrite',
  },
  paidBenchmark: { method: 'POST', path: PAID_BENCHMARK_PATH, family: 'adminWrite' },
  caseAdmit: { method: 'POST', path: BENCHMARK_CASE_ADMIT_PATH, family: 'caseAdmit' },
  clientEvalPlan: { method: 'POST', path: CUSTOM_ROUTER_EVAL_PLAN_PATH, family: 'clientEval' },
  clientEvalCase: { method: 'POST', path: CUSTOM_ROUTER_EVAL_CASE_PATH, family: 'clientEval' },
  clientEvalResult: { method: 'POST', path: CUSTOM_ROUTER_EVAL_RESULT_PATH, family: 'clientEval' },
} as const satisfies Record<string, GovernedRoute>;

/**
 * Every STS-governed route, exactly as its handler registers it. There is no copy to keep in
 * sync: every registration reads its method and path from {@link GOVERNED_ROUTE_MANIFEST}.
 */
export const GOVERNED_ROUTES: readonly GovernedRoute[] = Object.values(GOVERNED_ROUTE_MANIFEST);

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
 * One receiver for admission and discovery: one verifier and key-set cache per environment.
 * Its origin is fixed here, never read from the request (the auto-routing Worker's binding calls
 * name another host). There is no staging deployment, so staging names the local Worker on
 * loopback. A non-production deployment refuses caseAdmit with 500, so its metadata advertises
 * only the scopes a route there can use.
 */
const receiver = createInternalServiceReceiver({
  receiver: RECEIVER,
  audience: AUTO_ROUTING_BENCHMARK_STS_AUDIENCE,
  routes: Object.values(RECEIVER_ROUTES),
  resourceOrigins: { production: 'https://auto-routing-benchmark.kiloapps.io' },
  localOrigin: 'http://localhost:8814',
});

const NON_PRODUCTION_SCOPES = [
  ...new Set(
    Object.values(RECEIVER_ROUTES)
      .filter(route => route.scope !== ROUTE_CONTRACTS.caseAdmit.scope)
      .map(route => route.scope)
  ),
];

/** RFC 9728 protected-resource metadata path; every STS challenge names it. */
export const RESOURCE_METADATA_PATH = receiver.metadataPath;

/**
 * The deployment settings this receiver reads, only from the Worker's own configuration: the
 * environment configured in `STS_ENVIRONMENT`.
 */
export type AdminCredentialEnv = {
  STS_ENVIRONMENT?: string;
  /** This deployment's STS issuer; absent, `STS_ISSUERS` of the environment. */
  STS_ISSUER?: string;
};

/**
 * `GET /.well-known/oauth-protected-resource` (RFC 9728): the metadata the STS challenge names,
 * from configuration and code only; null when the STS environment is not configured.
 */
export function protectedResourceMetadata(env: Env & AdminCredentialEnv): Response | null {
  return receiver.stsProtectedResourceMetadata(
    env,
    env.STS_ENVIRONMENT === 'production' ? undefined : { scopes: NON_PRODUCTION_SCOPES }
  );
}

/**
 * The guard for benchmark admin, client and case-admit routes. Create it at module scope: one
 * verifier per environment, built on the first STS request, serves the isolate.
 */
export function createAuthMiddleware(): MiddlewareHandler<HonoEnv> {
  return async (c, next) => {
    // Everything the guard does not govern is public or has its own guard: `/health`, the
    // RFC 9728 metadata, the case-inference and container routes that precede this middleware,
    // and the 404 of an unmatched path. None reads a credential.
    const family = routeFamily(c.req.method, c.req.path);
    if (family === null) return next();
    const env: Env & AdminCredentialEnv = c.env;
    if (family === 'caseAdmit' && env.STS_ENVIRONMENT !== 'production') {
      console.error(
        JSON.stringify({
          event: 'auto_routing_benchmark_admin_auth_misconfigured',
          reason: 'case_admit_sts_environment',
        })
      );
      return Response.json(
        { error: 'server_misconfigured' },
        { status: 500, headers: { 'cache-control': 'no-store' } }
      );
    }
    const ctx = requestContext(c);
    const refused = await receiver.admitSts(c.req.raw, env, RECEIVER_ROUTES[family], {
      waitUntil: promise => ctx?.waitUntil(promise),
    });
    if (refused !== null) return refused;
    await next();
  };
}

export const authMiddleware = createAuthMiddleware();
