import {
  INTERNAL_READ_PROXY_AUDIT_ERROR_CODE_PATTERN,
  INTERNAL_READ_PROXY_DB_MAX_RESPONSE_BYTES,
  INTERNAL_READ_PROXY_PATHS,
  InternalReadProxyDbExplainRequestSchema,
  InternalReadProxyDbQueryRequestSchema,
  STS_INTERNAL_READ_PROXY_AXIOM_READ,
  STS_INTERNAL_READ_PROXY_BILLING_READ,
  STS_INTERNAL_READ_PROXY_DB_EXPLAIN,
  STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ,
  STS_INTERNAL_READ_PROXY_POSTHOG_READ,
  STS_INTERNAL_READ_PROXY_PYLON_READ,
  STS_INTERNAL_READ_PROXY_SENTRY_READ,
  STS_SCOPE_WORKLOADS,
  containsForbiddenSecretValue,
  serviceResultHttpStatus,
  type AuditEvent,
  type InternalReadProxyKnownService,
  type InternalReadProxyOperation,
  type InternalReadProxyServiceError,
} from '@kilocode/sts-contracts';
import type { z } from 'zod';
import { analyticsEngineRoute } from './analytics-engine/query';
import { axiomAplRoute } from './axiom/query';
import { billingRoutes } from './billing/routes';
import {
  executeReadOnlyExplain,
  executeReadOnlyQueryEncoded,
  type ExecuteQueryOptions,
  type executeReadOnlyQuery,
} from './db/query';
import { analyzeSingleStatementSql, type AnalyzedSql } from './db/sql-sanitize';
import type { Env } from './env';
import { perfProfileRoutes } from './perf-profile/routes';
import { posthogRoutes } from './posthog/routes';
import { r2Routes } from './r2/routes';
import { pylonRoutes } from './pylon/routes';
import { sentryRoutes } from './sentry/routes';
import type { AuthenticateTokenOutcome } from './token-ledger';
import { sha256Hex } from './token-ledger';
import { utf8ByteLength } from './upstream';

/** Request metadata every `query.*` audit event of a route carries after `operation`. */
export type RouteAuditMetadata = AuditEvent['data']['attributes'];

/** A successful answer; the post-execution audit records `durationMs`, `rowCount`, `truncated`. */
export type RouteOkResult = {
  status: 'ok';
  durationMs: number;
  rowCount?: number;
  truncated?: boolean;
};
export type RouteResult = RouteOkResult | InternalReadProxyServiceError;
export type RouteExecutionOutput = (
  | RouteOkResult
  | Pick<InternalReadProxyServiceError, 'status'>
) & {
  httpStatus: number;
  retryAfterSeconds: number | undefined;
  encodedBody: Uint8Array;
  /** Bounded machine error code for the `query.failed` audit event; never part of the wire body. */
  errorCode?: string;
  /**
   * Bounded transport teardown scheduled to outlive the response. Callers holding a concurrency
   * lease must keep it until this settles.
   */
  teardown?: Promise<unknown>;
};

const ENCODER = new TextEncoder();

/** Returns a bounded audit-safe error code, or `undefined` when invalid or secret-bearing. */
export function boundedAuditErrorCode(code: unknown): string | undefined {
  if (typeof code !== 'string') return undefined;
  if (!INTERNAL_READ_PROXY_AUDIT_ERROR_CODE_PATTERN.test(code)) return undefined;
  if (containsForbiddenSecretValue(code)) return undefined;
  return code;
}

export function compactRouteOutput(
  result: RouteResult,
  encodedBody: Uint8Array,
  errorCode?: string
): RouteExecutionOutput {
  const { status } = result;
  const httpStatus = serviceResultHttpStatus(result);
  const rawErrorCode = errorCode ?? (status === 'query_error' ? result.code : undefined);
  const boundedErrorCode = boundedAuditErrorCode(rawErrorCode);
  return status === 'ok'
    ? {
        status,
        httpStatus,
        encodedBody,
        retryAfterSeconds: undefined,
        durationMs: result.durationMs,
        rowCount: result.rowCount,
        truncated: result.truncated,
      }
    : {
        status,
        httpStatus,
        encodedBody,
        retryAfterSeconds:
          status === 'unavailable' || status === 'rate_limited'
            ? result.retryAfterSeconds
            : undefined,
        ...(boundedErrorCode === undefined ? {} : { errorCode: boundedErrorCode }),
      };
}

/**
 * Encodes `result` to JSON once. When `maxBytes` is set and an `ok` result exceeds it, the
 * encoded refusal (`response_too_large`) is returned instead, so callers never re-encode.
 */
export function encodeRouteOutput<Result extends RouteResult>(
  result: Result,
  maxBytes?: number,
  errorCode?: string
): RouteExecutionOutput {
  const encodedBody = ENCODER.encode(JSON.stringify(result));
  if (result.status === 'ok' && maxBytes !== undefined && encodedBody.byteLength > maxBytes) {
    const refusal: InternalReadProxyServiceError = { status: 'response_too_large' };
    const refusalBody = ENCODER.encode(JSON.stringify(refusal));
    return compactRouteOutput(refusal, refusalBody);
  }
  return compactRouteOutput(result, encodedBody, errorCode);
}

/**
 * Encodes a projected route result once, refusing with `response_too_large` when the wire body
 * exceeds `maxBytes`. `rowCount` is carried in the result metadata only, never in the wire body.
 */
export function encodeProjectedRouteOutput<Result extends RouteOkResult>(
  result: Result,
  rowCount: number | undefined,
  maxBytes: number
): RouteExecutionOutput {
  const encodedBody = ENCODER.encode(JSON.stringify(result));
  if (encodedBody.byteLength > maxBytes) {
    return encodeRouteOutput({ status: 'response_too_large' });
  }
  return compactRouteOutput({ status: 'ok', durationMs: result.durationMs, rowCount }, encodedBody);
}

/** Runs the admitted request; `hardDeadlineMs` is the absolute epoch deadline it must finish by. */
export type RouteExecutor = (options: { hardDeadlineMs: number }) => Promise<RouteExecutionOutput>;

export type RouteConnectionRefusal =
  | Exclude<InternalReadProxyServiceError, { status: 'forbidden' }>
  | (Extract<InternalReadProxyServiceError, { status: 'forbidden' }> & { target?: string });

export type AuthenticatedToken = Extract<AuthenticateTokenOutcome, { status: 'ok' }>;

export type QueryPrincipal =
  | { kind: 'admin-token'; token: AuthenticatedToken }
  | { kind: 'workload'; workload: string };

/** Backends a test replaces; production uses the real implementations. */
export type RouteDeps = {
  executeQuery?: typeof executeReadOnlyQuery;
  executeExplain?: typeof executeReadOnlyExplain;
  /** The upstream HTTP client of upstream-backed routes. */
  fetch?: typeof fetch;
};

/** Keeps background work (a secret bundle revalidation) alive past the response. */
export type WaitUntil = (promise: Promise<unknown>) => void;

export type WorkloadAuthConfig = Readonly<{
  scope: string;
  workloads: readonly string[];
}>;

/**
 * The single source of truth for services that accept STS workload JWTs on their data-plane
 * routes. Each service's scope and allowlist are derived from the STS contracts; a route opts in
 * with `allowWorkload: true`, so route metadata and workload auth can never drift.
 */
const WORKLOAD_AUTH_BY_SERVICE = {
  axiom: {
    scope: STS_INTERNAL_READ_PROXY_AXIOM_READ.scope,
    workloads: STS_SCOPE_WORKLOADS[STS_INTERNAL_READ_PROXY_AXIOM_READ.scope],
  },
  billing: {
    scope: STS_INTERNAL_READ_PROXY_BILLING_READ.scope,
    workloads: STS_SCOPE_WORKLOADS[STS_INTERNAL_READ_PROXY_BILLING_READ.scope],
  },
  db: {
    scope: STS_INTERNAL_READ_PROXY_DB_EXPLAIN.scope,
    workloads: STS_SCOPE_WORKLOADS[STS_INTERNAL_READ_PROXY_DB_EXPLAIN.scope],
  },
  'perf-profile': {
    scope: STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ.scope,
    workloads: STS_SCOPE_WORKLOADS[STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ.scope],
  },
  posthog: {
    scope: STS_INTERNAL_READ_PROXY_POSTHOG_READ.scope,
    workloads: STS_SCOPE_WORKLOADS[STS_INTERNAL_READ_PROXY_POSTHOG_READ.scope],
  },
  pylon: {
    scope: STS_INTERNAL_READ_PROXY_PYLON_READ.scope,
    workloads: STS_SCOPE_WORKLOADS[STS_INTERNAL_READ_PROXY_PYLON_READ.scope],
  },
  sentry: {
    scope: STS_INTERNAL_READ_PROXY_SENTRY_READ.scope,
    workloads: STS_SCOPE_WORKLOADS[STS_INTERNAL_READ_PROXY_SENTRY_READ.scope],
  },
} as const satisfies Partial<Record<InternalReadProxyKnownService, WorkloadAuthConfig>>;

export type WorkloadDataService = keyof typeof WORKLOAD_AUTH_BY_SERVICE;

export type RouteWorkloadAuth = WorkloadAuthConfig & { readonly service: WorkloadDataService };

export type ProxyRouteDefinition<S extends InternalReadProxyKnownService, Body> = {
  service: S;
  operation: InternalReadProxyOperation<S>;
  bodySchema: z.ZodType<Body>;
  invalidBodyMessage: string;
  /** Opts this route into STS workload JWT auth; only valid for workload data services. */
  allowWorkload?: S extends WorkloadDataService ? true : never;
  /** Optional specific reason for a refused body, for the 400 message only; never echoes input. */
  describeInvalidBody?: (value: unknown, error: z.ZodError) => string | undefined;
  buildAuditMetadata(body: Body): Promise<RouteAuditMetadata>;
  /**
   * Resolves the backend closure (binding or isolate-cached STS secret) before atomic ledger
   * admission so `admitExecution` can commit `query.admitted` in one transaction. The returned
   * executor runs ONLY after atomic admission succeeds, and no secret ever reaches the caller.
   */
  connect(
    env: Env,
    deps: RouteDeps,
    body: Body,
    waitUntil: WaitUntil,
    principal: QueryPrincipal
  ): Promise<RouteExecutor | RouteConnectionRefusal>;
};

/** A validated request bound to its route. */
export type RouteRequest = {
  buildAuditMetadata(): Promise<RouteAuditMetadata>;
  connect(
    env: Env,
    deps: RouteDeps,
    waitUntil: WaitUntil,
    principal: QueryPrincipal
  ): Promise<RouteExecutor | RouteConnectionRefusal>;
};

export type RouteParseResult =
  | { ok: true; request: RouteRequest }
  | { ok: false; invalidBodyMessage: string };

export type ProxyRoute = {
  service: InternalReadProxyKnownService;
  operation: string;
  invalidBodyMessage: string;
  /** Present only when the route accepts STS workload JWTs; bound to the route's own service. */
  workloadAuth?: RouteWorkloadAuth;
  /** Returns the validated request or the refusal message when the body fails the route's schema. */
  parse(value: unknown): RouteParseResult;
};

function isWorkloadDataService(
  service: InternalReadProxyKnownService
): service is WorkloadDataService {
  return service in WORKLOAD_AUTH_BY_SERVICE;
}

function resolveWorkloadAuth(
  service: InternalReadProxyKnownService,
  allowWorkload: boolean
): RouteWorkloadAuth | undefined {
  if (!allowWorkload || !isWorkloadDataService(service)) return undefined;
  return { service, ...WORKLOAD_AUTH_BY_SERVICE[service] };
}

function defineRoute<S extends InternalReadProxyKnownService, Body>(
  route: ProxyRouteDefinition<S, Body>
): ProxyRoute {
  return {
    service: route.service,
    operation: route.operation,
    invalidBodyMessage: route.invalidBodyMessage,
    workloadAuth: resolveWorkloadAuth(route.service, route.allowWorkload === true),
    parse(value) {
      const parsed = route.bodySchema.safeParse(value);
      if (!parsed.success) {
        return {
          ok: false,
          invalidBodyMessage:
            route.describeInvalidBody?.(value, parsed.error) ?? route.invalidBodyMessage,
        };
      }
      const body = parsed.data;
      return {
        ok: true,
        request: {
          buildAuditMetadata: () => route.buildAuditMetadata(body),
          connect: (env, deps, waitUntil, principal) =>
            route.connect(env, deps, body, waitUntil, principal),
        },
      };
    },
  };
}

/** The DB query and explain routes share one connect shape and a single SQL lexing pass. */
function dbRoute<Body extends { sql: string }>(
  operation: InternalReadProxyOperation<'db'>,
  bodySchema: z.ZodType<Body>,
  invalidBodyMessage: string,
  runWithOptions: (
    deps: RouteDeps,
    connectionString: string,
    body: Body,
    options: ExecuteQueryOptions
  ) => Promise<RouteExecutionOutput>,
  allowWorkload = false
): ProxyRoute {
  return {
    service: 'db',
    operation,
    invalidBodyMessage,
    workloadAuth: resolveWorkloadAuth('db', allowWorkload),
    parse(value) {
      const parsed = bodySchema.safeParse(value);
      if (!parsed.success) return { ok: false, invalidBodyMessage };
      const body = parsed.data;
      let analyzed: AnalyzedSql | undefined;
      const getAnalyzed = (): AnalyzedSql => (analyzed ??= analyzeSingleStatementSql(body.sql));
      return {
        ok: true,
        request: {
          async buildAuditMetadata() {
            return {
              sqlSha256: await sha256Hex(body.sql),
              sqlLength: utf8ByteLength(body.sql),
              sqlPreview: getAnalyzed().preview,
            };
          },
          async connect(env, deps, waitUntil) {
            const connectionString = env.DB_REPLICA?.connectionString;
            if (!connectionString) return DB_REPLICA_UNAVAILABLE;
            return async ({ hardDeadlineMs }) => {
              let teardown: Promise<unknown> | undefined;
              let errorCode: string | undefined;
              const output = await runWithOptions(deps, connectionString, body, {
                hardDeadlineMs,
                preNormalized: getAnalyzed().normalized,
                waitUntil,
                onTeardown: promise => {
                  teardown = promise;
                },
                onErrorCode: code => {
                  errorCode = boundedAuditErrorCode(code);
                },
              });
              const audited =
                output.status !== 'ok' && output.errorCode === undefined && errorCode !== undefined
                  ? { ...output, errorCode }
                  : output;
              return teardown === undefined ? audited : { ...audited, teardown };
            };
          },
        },
      };
    },
  };
}

const DB_REPLICA_UNAVAILABLE: InternalReadProxyServiceError = {
  status: 'unavailable',
  retryAfterSeconds: 30,
};

const ROUTES: ReadonlyMap<string, ProxyRoute> = new Map<string, ProxyRoute>([
  [INTERNAL_READ_PROXY_PATHS.analyticsEngineSql, defineRoute(analyticsEngineRoute)],
  [
    INTERNAL_READ_PROXY_PATHS.dbQuery,
    dbRoute(
      'query',
      InternalReadProxyDbQueryRequestSchema,
      'invalid DB query body',
      async (deps, connectionString, body, options) => {
        if (deps.executeQuery !== undefined) {
          return encodeRouteOutput(
            await deps.executeQuery(connectionString, body, options),
            INTERNAL_READ_PROXY_DB_MAX_RESPONSE_BYTES
          );
        }
        const { result, preEncodedBody } = await executeReadOnlyQueryEncoded(
          connectionString,
          body,
          options
        );
        return preEncodedBody !== undefined
          ? compactRouteOutput(result, preEncodedBody)
          : encodeRouteOutput(result, INTERNAL_READ_PROXY_DB_MAX_RESPONSE_BYTES);
      }
    ),
  ],
  [
    INTERNAL_READ_PROXY_PATHS.dbExplain,
    dbRoute(
      'explain',
      InternalReadProxyDbExplainRequestSchema,
      'invalid DB explain body',
      async (deps, connectionString, body, options) =>
        encodeRouteOutput(
          await (deps.executeExplain ?? executeReadOnlyExplain)(connectionString, body, options),
          INTERNAL_READ_PROXY_DB_MAX_RESPONSE_BYTES
        ),
      true
    ),
  ],
  [INTERNAL_READ_PROXY_PATHS.axiomApl, defineRoute(axiomAplRoute)],
  ...sentryRoutes(defineRoute),
  ...r2Routes(defineRoute),
  ...billingRoutes(defineRoute),
  ...posthogRoutes(defineRoute),
  ...pylonRoutes(defineRoute),
  ...perfProfileRoutes(defineRoute),
]);

/** The data-plane route registered at exactly `pathname`. */
export function findRoute(pathname: string): ProxyRoute | undefined {
  return ROUTES.get(pathname);
}
