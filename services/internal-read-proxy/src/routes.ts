import {
  INTERNAL_READ_PROXY_PATHS,
  InternalReadProxyDbExplainRequestSchema,
  InternalReadProxyDbQueryRequestSchema,
  type AuditEvent,
  type InternalReadProxyKnownService,
  type InternalReadProxyOperation,
  type InternalReadProxyServiceError,
} from '@kilocode/sts-contracts';
import type { z } from 'zod';
import { analyticsEngineRoute } from './analytics-engine/query';
import { axiomAplRoute } from './axiom/query';
import { executeReadOnlyExplain, executeReadOnlyQuery } from './db/query';
import { redactSqlPreview } from './db/sql-sanitize';
import type { Env } from './env';
import { r2Routes } from './r2/routes';
import { sentryRoutes } from './sentry/routes';
import type { AuthenticateTokenOutcome } from './token-ledger';
import { sha256Hex } from './token-ledger';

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
export type RouteExecutionOutput = {
  result: RouteResult;
  bytesOut: number;
  /**
   * Pre-encoded UTF-8 JSON body for `result.status === 'ok'` whose byte length equals `bytesOut`.
   * Handler falls back to JSON-encoding `result` if either invariant does not hold.
   */
  encodedBody?: Uint8Array | string;
};

/** Runs the admitted request; `hardDeadlineMs` is the absolute epoch deadline it must finish by. */
export type RouteExecutor = (options: { hardDeadlineMs: number }) => Promise<RouteExecutionOutput>;

export type RouteConnectionRefusal =
  | Exclude<InternalReadProxyServiceError, { status: 'forbidden' }>
  | (Extract<InternalReadProxyServiceError, { status: 'forbidden' }> & { target?: string });

type AuthenticatedToken = Extract<AuthenticateTokenOutcome, { status: 'ok' }>;

/** Backends a test replaces; production uses the real implementations. */
export type RouteDeps = {
  executeQuery?: typeof executeReadOnlyQuery;
  executeExplain?: typeof executeReadOnlyExplain;
  /** The upstream HTTP client of upstream-backed routes. */
  fetch?: typeof fetch;
};

/** Keeps background work (a secret bundle revalidation) alive past the response. */
export type WaitUntil = (promise: Promise<unknown>) => void;

export type ProxyRouteDefinition<S extends InternalReadProxyKnownService, Body> = {
  service: S;
  operation: InternalReadProxyOperation<S>;
  bodySchema: z.ZodType<Body>;
  invalidBodyMessage: string;
  buildAuditMetadata(body: Body): Promise<RouteAuditMetadata>;
  /**
   * Resolves the backend (binding, credential) after atomic ledger admission and before recording
   * `query.admitted`, so a route that cannot run refuses without leaving an admitted audit row.
   */
  connect(
    env: Env,
    deps: RouteDeps,
    body: Body,
    waitUntil: WaitUntil,
    authToken: AuthenticatedToken
  ): Promise<RouteExecutor | RouteConnectionRefusal>;
};

/** A validated request bound to its route. */
export type RouteRequest = {
  buildAuditMetadata(): Promise<RouteAuditMetadata>;
  connect(
    env: Env,
    deps: RouteDeps,
    waitUntil: WaitUntil,
    authToken: AuthenticatedToken
  ): Promise<RouteExecutor | RouteConnectionRefusal>;
};

export type ProxyRoute = {
  service: InternalReadProxyKnownService;
  operation: string;
  invalidBodyMessage: string;
  /** `null` when the body fails the route's schema. */
  parse(value: unknown): RouteRequest | null;
};

function defineRoute<S extends InternalReadProxyKnownService, Body>(
  route: ProxyRouteDefinition<S, Body>
): ProxyRoute {
  return {
    service: route.service,
    operation: route.operation,
    invalidBodyMessage: route.invalidBodyMessage,
    parse(value) {
      const parsed = route.bodySchema.safeParse(value);
      if (!parsed.success) return null;
      const body = parsed.data;
      return {
        buildAuditMetadata: () => route.buildAuditMetadata(body),
        connect: (env, deps, waitUntil, authToken) =>
          route.connect(env, deps, body, waitUntil, authToken),
      };
    },
  };
}

async function sqlAuditMetadata(body: { sql: string }): Promise<RouteAuditMetadata> {
  return {
    sqlSha256: await sha256Hex(body.sql),
    sqlLength: new TextEncoder().encode(body.sql).byteLength,
    sqlPreview: redactSqlPreview(body.sql),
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
    defineRoute({
      service: 'db',
      operation: 'query',
      bodySchema: InternalReadProxyDbQueryRequestSchema,
      invalidBodyMessage: 'invalid DB query body',
      buildAuditMetadata: sqlAuditMetadata,
      async connect(env, deps, body) {
        const connectionString = env.DB_REPLICA?.connectionString;
        if (!connectionString) return DB_REPLICA_UNAVAILABLE;
        const execute = deps.executeQuery ?? executeReadOnlyQuery;
        return async ({ hardDeadlineMs }) =>
          await execute(connectionString, body, { hardDeadlineMs });
      },
    }),
  ],
  [
    INTERNAL_READ_PROXY_PATHS.dbExplain,
    defineRoute({
      service: 'db',
      operation: 'explain',
      bodySchema: InternalReadProxyDbExplainRequestSchema,
      invalidBodyMessage: 'invalid DB explain body',
      buildAuditMetadata: sqlAuditMetadata,
      async connect(env, deps, body) {
        const connectionString = env.DB_REPLICA?.connectionString;
        if (!connectionString) return DB_REPLICA_UNAVAILABLE;
        const execute = deps.executeExplain ?? executeReadOnlyExplain;
        return async ({ hardDeadlineMs }) =>
          await execute(connectionString, body, { hardDeadlineMs });
      },
    }),
  ],
  [INTERNAL_READ_PROXY_PATHS.axiomApl, defineRoute(axiomAplRoute)],
  ...sentryRoutes(defineRoute),
  ...r2Routes(defineRoute),
]);

/** The data-plane route registered at exactly `pathname`. */
export function findRoute(pathname: string): ProxyRoute | undefined {
  return ROUTES.get(pathname);
}
