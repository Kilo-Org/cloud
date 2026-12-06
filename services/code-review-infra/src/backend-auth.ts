import {
  STS_CODE_REVIEW_CANCEL,
  STS_CODE_REVIEW_DISPATCH,
  STS_CODE_REVIEW_RETRY_FRESH,
  STS_CODE_REVIEW_STATUS_READ,
} from '@kilocode/sts-contracts';
import { backendAuthMiddleware } from '@kilocode/worker-utils';
import { callerLabel, observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import {
  createInternalServiceReceiver,
  type InternalRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import { honoExecutionCtx } from '@kilocode/worker-utils/sts-sender';
import type { Context, MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';

/**
 * The credential of the review routes (design 6.5, D59: web's shared `BACKEND_AUTH_TOKEN` bearer
 * moved to an STS service token with the `code-review` audience, which is now the routes' only
 * credential). `/health` and unmatched paths keep the `BACKEND_AUTH_TOKEN` check.
 */

/** The STS audience of this Worker; all four review scopes belong to it. */
export const CODE_REVIEW_STS_AUDIENCE = STS_CODE_REVIEW_DISPATCH.audience;

/** The one workload that sends to the review routes; STS grants their scopes to it alone. */
export const REVIEW_SENDER = 'web';

const REVIEW_ROUTE_NAMES = ['dispatch', 'statusRead', 'cancel', 'retryFresh'] as const;
export type ReviewRouteName = (typeof REVIEW_ROUTE_NAMES)[number];

/** One review route: as registered with Hono, and its one STS scope. */
type ReviewRoute = { method: 'GET' | 'POST'; path: string; scope: string };

/**
 * Each review route and its contract. `index.ts` registers each route under this method and path,
 * so the middleware finds a request's scope from the route Hono matched, never from a request value
 * of its own. The route repeats the workload check, so a policy change alone never opens a route.
 */
export const REVIEW_ROUTES: Readonly<Record<ReviewRouteName, ReviewRoute>> = {
  dispatch: {
    method: 'POST',
    path: '/review',
    scope: STS_CODE_REVIEW_DISPATCH.scope,
  },
  statusRead: {
    method: 'GET',
    path: '/reviews/:reviewId/status',
    scope: STS_CODE_REVIEW_STATUS_READ.scope,
  },
  cancel: {
    method: 'POST',
    path: '/reviews/:reviewId/cancel',
    scope: STS_CODE_REVIEW_CANCEL.scope,
  },
  retryFresh: {
    method: 'POST',
    path: '/reviews/:reviewId/retry-fresh',
    scope: STS_CODE_REVIEW_RETRY_FRESH.scope,
  },
};

/** The receiver contract of each review route, labelled by the route a refusal names. */
const RECEIVER_ROUTES = {
  dispatch: {
    label: 'dispatch',
    scope: REVIEW_ROUTES.dispatch.scope,
    workloads: [REVIEW_SENDER],
    legacyHeader: 'x-internal-api-key',
  },
  statusRead: {
    label: 'statusRead',
    scope: REVIEW_ROUTES.statusRead.scope,
    workloads: [REVIEW_SENDER],
    legacyHeader: 'x-internal-api-key',
  },
  cancel: {
    label: 'cancel',
    scope: REVIEW_ROUTES.cancel.scope,
    workloads: [REVIEW_SENDER],
    legacyHeader: 'x-internal-api-key',
  },
  retryFresh: {
    label: 'retryFresh',
    scope: REVIEW_ROUTES.retryFresh.scope,
    workloads: [REVIEW_SENDER],
    legacyHeader: 'x-internal-api-key',
  },
} as const satisfies Record<ReviewRouteName, InternalRouteContract>;

/**
 * The counter's receiver and label (design section 9.4, item 9), as before this switch: every path
 * counts under `review`, which saved queries and dashboards read. Refusal lines name the route.
 */
const RECEIVER = 'code-review-infra';
const COUNTER_ROUTE = 'review';

/**
 * This Worker's origin in each STS environment: the RFC 9728 `resource` and the base of the
 * challenge's metadata URL. Fixed here, never read from the request. Production is the script's
 * `workers.dev` address (it has no routes); there is no staging deployment.
 */
function createReceiver() {
  return createInternalServiceReceiver({
    receiver: RECEIVER,
    audience: CODE_REVIEW_STS_AUDIENCE,
    routes: Object.values(RECEIVER_ROUTES),
    resourceOrigins: { production: 'https://kilo-code-review-worker.engineering-e11.workers.dev' },
    localOrigin: 'http://localhost:8789',
  });
}

const metadataReceiver = createReceiver();

/** RFC 9728 protected-resource metadata path; every STS challenge names it. */
export const RESOURCE_METADATA_PATH = metadataReceiver.metadataPath;

/**
 * The deployment settings the review routes read, only from the Worker's own configuration:
 * `STS_ENVIRONMENT`, the one `env` claim and issuer STS tokens must carry.
 */
export type BackendCredentialEnv = {
  STS_ENVIRONMENT?: string;
  /** This deployment's STS issuer; absent, `STS_ISSUERS` of the environment. */
  STS_ISSUER?: string;
};

/**
 * `GET /.well-known/oauth-protected-resource` (RFC 9728): the document the STS challenge names,
 * from configuration and code only. Null when the STS environment is not configured, and the path
 * behaves as any unmatched path.
 */
export function protectedResourceMetadata(env: BackendCredentialEnv): Response | null {
  return metadataReceiver.stsProtectedResourceMetadata(env);
}

/** The review route Hono matched for this request, or null for every other path. */
function reviewRouteOf(c: Context): ReviewRouteName | null {
  const handler = matchedRoutes(c).at(-1);
  if (handler === undefined) return null;
  return (
    REVIEW_ROUTE_NAMES.find(
      name =>
        REVIEW_ROUTES[name].method === handler.method && REVIEW_ROUTES[name].path === handler.path
    ) ?? null
  );
}

type MaybePromise<T> = T | Promise<T>;

/**
 * The guard of every path. `getSecret` reads `BACKEND_AUTH_TOKEN`, undefined when unavailable.
 * Create it once at module scope: it holds one STS verifier per environment, built on the first
 * STS request, so its key set serves every later request of the isolate. A fresh guard (tests)
 * builds its own key set.
 *
 * `/health` and unmatched paths keep the original `backendAuthMiddleware` check: no scope names
 * them.
 */
export function createBackendAuth<E extends { Bindings: BackendCredentialEnv }>(
  getSecret: (c: Context<E>) => MaybePromise<string | undefined>
): MiddlewareHandler<E> {
  // The original check and counter label.
  const legacyOnly = backendAuthMiddleware<E>(getSecret, {
    receiver: RECEIVER,
    route: COUNTER_ROUTE,
  });
  const receiver = createReceiver();

  return async (c, next) => {
    const route = reviewRouteOf(c);
    if (route === null) return legacyOnly(c, next);
    const ctx = honoExecutionCtx(c);
    const refused = await receiver.admitSts(c.req.raw, c.env, RECEIVER_ROUTES[route], {
      waitUntil: promise => ctx?.waitUntil(promise),
      onStsVerified: workload =>
        observeInternalAuth(RECEIVER, COUNTER_ROUTE, 'sts', callerLabel(workload)),
    });
    if (refused !== null) return refused;
    return next();
  };
}
