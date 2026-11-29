import { timingSafeEqual } from '@kilocode/encryption';
import {
  STS_CODE_REVIEW_CANCEL,
  STS_CODE_REVIEW_DISPATCH,
  STS_CODE_REVIEW_RETRY_FRESH,
  STS_CODE_REVIEW_STATUS_READ,
  LOCAL_STS_ISSUER,
  stsIssuerOf,
  StsEnvironmentSchema,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import {
  createVerifier,
  failureResponse,
  httpJwksSource,
  type Verifier,
  type WaitUntil,
} from '@kilocode/verify';
import { backendAuthMiddleware, extractBearerToken } from '@kilocode/worker-utils';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import type { Context, MiddlewareHandler, Next } from 'hono';
import { matchedRoutes } from 'hono/route';
import { secretsComparison, type SecretsCompareEnv } from './secrets-compare';

/**
 * Which credentials the review routes accept (design 6.5, D59: web's shared `BACKEND_AUTH_TOKEN`
 * bearer moves to an STS service token with the `code-review` audience). The values are o11y's
 * `ADMIN_CREDENTIAL_ACCEPT` values, and the set is closed: any other value answers 500 on the review
 * routes, never a default. Unset or empty means `legacy-only`, exactly the check before this switch.
 * Rollback is a redeploy with the value set back to `legacy-only`, independent of web's own
 * `CODE_REVIEW_WORKER_SENDER_AUTH`.
 */
export const BACKEND_CREDENTIAL_ACCEPT_MODES = [
  'disabled',
  'legacy-only',
  'legacy-and-sts',
  'sts-only',
] as const;
export type BackendCredentialAcceptMode = (typeof BACKEND_CREDENTIAL_ACCEPT_MODES)[number];

type Acceptance = { legacy: boolean; sts: boolean };

const ACCEPTANCE: Readonly<Record<BackendCredentialAcceptMode, Acceptance>> = {
  disabled: { legacy: false, sts: false },
  'legacy-only': { legacy: true, sts: false },
  'legacy-and-sts': { legacy: true, sts: true },
  'sts-only': { legacy: false, sts: true },
};

function isAcceptMode(mode: string): mode is BackendCredentialAcceptMode {
  return Object.hasOwn(ACCEPTANCE, mode);
}

/** The credentials `mode` admits, or null when the value is outside the closed set. */
export function backendCredentialAcceptance(mode: string | undefined): Acceptance | null {
  if (mode === undefined || mode === '') return ACCEPTANCE['legacy-only'];
  return isAcceptMode(mode) ? ACCEPTANCE[mode] : null;
}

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
const RESOURCE_ORIGINS: Readonly<Partial<Record<StsEnvironment, string>>> = {
  production: 'https://kilo-code-review-worker.engineering-e11.workers.dev',
  // The local run: this Worker has no staging deployment.
  staging: 'http://localhost:8789',
};

/** The local run's origin: `wrangler dev` on its fixed port, never a deployment. */
const LOCAL_ORIGIN = 'http://localhost:8789';

/** RFC 9728 protected-resource metadata path; every STS 401 challenge names it. */
export const RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';

/**
 * The deployment settings the review routes read, only from the Worker's own configuration:
 * `BACKEND_CREDENTIAL_ACCEPT` (default `legacy-only`) and `STS_ENVIRONMENT`, the one `env` claim
 * and issuer STS tokens must carry.
 */
export type BackendCredentialEnv = {
  BACKEND_CREDENTIAL_ACCEPT?: string;
  STS_ENVIRONMENT?: string;
  /** This deployment's STS issuer; absent, `STS_ISSUERS` of the environment. */
  STS_ISSUER?: string;
};

type StsRouteConfig = { environment: StsEnvironment; issuer: string; origin: string };

/**
 * The STS environment, issuer and this Worker's origin there, or the configuration error. No I/O.
 * A local run names the loopback issuer `sts-local` serves and its own origin.
 */
function stsRouteConfig(env: BackendCredentialEnv): StsRouteConfig | { error: string } {
  const environment = StsEnvironmentSchema.safeParse(env.STS_ENVIRONMENT);
  if (!environment.success) return { error: 'sts_environment' };
  const issuer = stsIssuerOf(environment.data, env.STS_ISSUER);
  if (issuer === null) return { error: 'sts_issuer' };
  const origin =
    issuer === LOCAL_STS_ISSUER ? LOCAL_ORIGIN : RESOURCE_ORIGINS[environment.data];
  if (origin === undefined) return { error: 'resource_origin' };
  return { environment: environment.data, issuer, origin };
}

/**
 * `GET /.well-known/oauth-protected-resource` (RFC 9728): the document the STS challenge names,
 * only while the mode admits STS and its environment is configured; otherwise null, and the path
 * behaves as any unmatched path. Built from configuration and code only.
 */
export function protectedResourceMetadata(env: BackendCredentialEnv): Response | null {
  if (backendCredentialAcceptance(env.BACKEND_CREDENTIAL_ACCEPT)?.sts !== true) return null;
  const config = stsRouteConfig(env);
  if ('error' in config) return null;
  return Response.json(
    {
      resource: config.origin,
      authorization_servers: [config.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: REVIEW_ROUTE_NAMES.map(name => REVIEW_ROUTES[name].scope),
    },
    { headers: { 'cache-control': 'public, max-age=300' } }
  );
}

const NO_STORE = { 'cache-control': 'no-store' };

function misconfigured(reason: string): Response {
  console.error(JSON.stringify({ event: 'code_review_backend_auth_misconfigured', reason }));
  return Response.json({ error: 'server_misconfigured' }, { status: 500, headers: NO_STORE });
}

function refusedLog(route: ReviewRouteName, status: number, reason: string): void {
  // Never the credential: the route, the status and the rule only.
  console.warn(JSON.stringify({ event: 'code_review_backend_sts_refused', route, status, reason }));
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
 * STS request, so its key set serves every later request of the isolate. In `legacy-only` it is
 * the original `backendAuthMiddleware` check and builds and fetches nothing.
 *
 * `/health` and unmatched paths keep that original check in every mode: no scope names them.
 */
export function createBackendAuth<E extends { Bindings: BackendCredentialEnv & SecretsCompareEnv }>(
  getSecret: (c: Context<E>) => MaybePromise<string | undefined>
): MiddlewareHandler<E> {
  // The original check and counter label.
  const legacyOnly = backendAuthMiddleware<E>(getSecret, {
    receiver: RECEIVER,
    route: COUNTER_ROUTE,
  });
  const verifiers = new Map<string, Verifier<false>>();

  /**
   * Runs `next`, then starts the one shadow comparison after an admitted review request. It reads
   * no credential itself and never waits for the comparison; a refusal stops before `next`, so it
   * starts nothing. Only a registered review route reaches this wrapper (the top of the guard sends
   * every other path to the original check).
   */
  async function admitted(c: Context<E>, next: Next): Promise<void> {
    await next();
    secretsComparison.admitted(c.env, () => {
      try {
        return c.executionCtx;
      } catch {
        return undefined;
      }
    });
  }

  function verifierFor({ environment, issuer, origin }: StsRouteConfig): Verifier<false> {
    const key = `${environment}|${issuer}`;
    const held = verifiers.get(key);
    if (held !== undefined) return held;
    // The key set comes from the issuer's own origin; the STS binding serves no key set.
    const verifier = createVerifier({
      audience: CODE_REVIEW_STS_AUDIENCE,
      environment,
      resourceMetadataUrl: `${origin}${RESOURCE_METADATA_PATH}`,
      // The registry is the default `STS_SCOPE_REGISTRY`, where the four review scopes live.
      sts: { issuer, jwks: httpJwksSource(issuer) },
    });
    verifiers.set(key, verifier);
    return verifier;
  }

  /**
   * Whether `authorization` carries exactly the shared secret, compared as `backendAuthMiddleware`
   * compares it. An unavailable or empty secret matches nothing, so the request goes to the STS
   * check.
   */
  async function isSharedSecret(c: Context<E>, authorization: string | null): Promise<boolean> {
    const secret = await getSecret(c);
    if (!secret || secret.trim() === '') return false;
    const bearer = extractBearerToken(authorization);
    return bearer !== null && timingSafeEqual(bearer, secret);
  }

  /** The STS check alone: a refusal here is final and never reaches the shared secret. */
  async function stsCheck(
    c: Context<E>,
    route: ReviewRouteName,
    authorization: string | null,
    config: StsRouteConfig
  ): Promise<Response | null> {
    const { scope } = REVIEW_ROUTES[route];
    const result = await verifierFor(config).verify(
      authorization,
      { issuer: 'sts', scope },
      { waitUntil: waitUntilOf(c) }
    );
    if (!result.ok) {
      refusedLog(route, result.status, result.reason);
      return failureResponse(result);
    }
    const workload = result.caller.kind === 'service' ? result.caller.workload : null;
    if (workload !== REVIEW_SENDER) {
      refusedLog(route, 403, 'workload_not_allowed');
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
    observeInternalAuth(RECEIVER, COUNTER_ROUTE, 'sts', callerLabel(workload));
    return null;
  }

  return async (c, next) => {
    const route = reviewRouteOf(c);
    if (route === null) return legacyOnly(c, next);
    const acceptance = backendCredentialAcceptance(c.env.BACKEND_CREDENTIAL_ACCEPT);
    if (acceptance === null) return misconfigured('accept_mode');
    // The default: exactly the original check. No verifier, key set or new header read.
    if (acceptance.legacy && !acceptance.sts) return legacyOnly(c, () => admitted(c, next));
    if (!acceptance.legacy && !acceptance.sts) return c.json({ error: 'Unauthorized' }, 401);

    // Both credentials arrive in `Authorization: Bearer`, so one request carries at most one. In
    // `legacy-and-sts` the shared secret is compared exactly first; every other value, a malformed
    // token included, goes to the STS check, whose refusal is final. `sts-only` never reads the
    // secret.
    const authorization = c.req.header('Authorization') ?? null;
    if (acceptance.legacy && (await isSharedSecret(c, authorization))) {
      observeInternalAuth(
        RECEIVER,
        COUNTER_ROUTE,
        'legacy_shared_secret',
        callerLabel(c.req.header(INTERNAL_CALLER_HEADER) ?? null)
      );
      return admitted(c, next);
    }
    const config = stsRouteConfig(c.env);
    if ('error' in config) return misconfigured(config.error);
    return (await stsCheck(c, route, authorization, config)) ?? (await next());
  };
}

/**
 * The request's `waitUntil`, or a no-op outside a request context (Hono's `executionCtx` getter
 * throws there, which is how unit tests call the routes); a key-set refresh then runs unkept.
 */
function waitUntilOf(c: Context): WaitUntil {
  try {
    const ctx = c.executionCtx;
    return promise => ctx.waitUntil(promise);
  } catch {
    return () => {};
  }
}
