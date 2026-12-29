import { createMiddleware } from 'hono/factory';
import type { MiddlewareHandler } from 'hono';
import { drizzle } from 'drizzle-orm/node-postgres';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { AI_ATTRIBUTION_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { verifyKiloTokenForResource } from '@kilocode/worker-utils/kilo-token-policy';
import {
  AI_ATTRIBUTION_ATTRIBUTIONS_WRITE_SCOPE,
  AI_ATTRIBUTION_IDENTITY_READ_SCOPE,
  isInteractiveUserUtsGrant,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import {
  createUtsUserGate,
  mergeProtectedResourceMetadata,
  type UtsFeedBinding,
  stsFeedAuthFromEnv,
  type StsFeedEnv,
  type UserBearerEnv,
  type UtsUserGate,
  type UtsUserRoute,
} from '@kilocode/worker-uts-auth';
import { logger } from './logger';
import { currentTraceContext, traceLogFields } from '../trace';
import type { HonoContext } from '../ai-attribution.worker';
import { OrganizationJWTPayload } from '../schemas';
import { honoExecutionCtx } from '@kilocode/worker-utils/sts-sender';
import { readAiAttributionSecret } from '../secrets';
import {
  findAttributionIdentityVerdict,
  type AttributionIdentityClaims,
  type AttributionIdentityVerdict,
} from './attribution-identity';

// Attribution writes from a token whose account or organization access stopped are best
// retried once the dependency that decides it answers again.
const ACCOUNT_CHECK_RETRY_AFTER_SECONDS = 5;
const ACCOUNT_CHECK_TIMEOUT_MS = 2_000;

export type AttributionIdentityCheck = (
  env: HonoContext['Bindings'],
  claims: AttributionIdentityClaims
) => Promise<AttributionIdentityVerdict>;

const checkIdentityInDatabase: AttributionIdentityCheck = async (env, claims) => {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString, {
    // Bound the connection as well as the statement: a database that stops accepting
    // connections must reach the retryable answer instead of waiting on the pool.
    connectionTimeoutMillis: ACCOUNT_CHECK_TIMEOUT_MS,
    statement_timeout: ACCOUNT_CHECK_TIMEOUT_MS,
  });
  // A follow-up domain-authority read reuses this connection instead of letting the pool's
  // `maxUses: 1` teardown close it and acquire a fresh one for the second statement.
  const client = await db.$client.connect();
  let failed = false;
  let failure: unknown;
  try {
    const scopedDb = drizzle(client) as unknown as Pick<WorkerDb, 'select'>;
    return await findAttributionIdentityVerdict(scopedDb, claims);
  } catch (error) {
    failed = true;
    failure = error;
    throw error;
  } finally {
    if (!failed) client.release();
    else client.release(failure instanceof Error ? failure : true);
  }
};

/**
 * Derives a route contract from its registry entry so the Worker cannot drift from the central
 * scope registry. Construction fails closed if the registry stops requiring the session and
 * organization claim these attribution routes rely on.
 */
function attributionUtsRoute(scope: string): UtsUserRoute {
  const entry = utsScopeEntry(scope);
  if (
    entry === null ||
    entry.audience !== AI_ATTRIBUTION_AUDIENCE ||
    !entry.requiresSession ||
    !entry.requiresOrgClaim
  ) {
    throw new Error(
      `AI attribution UTS scope ${scope} does not require a session and organization`
    );
  }
  return { scope, requiresSession: true, org: 'required' };
}

/**
 * The UTS contract of the two `/attributions` routes. Both act in the token's organization, so a
 * token without one is refused, and each route names the one scope it needs; the scope registry
 * decides which clients may hold it and caps its lifetime.
 */
export const ATTRIBUTION_UTS_ROUTES = {
  identityRead: attributionUtsRoute(AI_ATTRIBUTION_IDENTITY_READ_SCOPE),
  attributionsWrite: attributionUtsRoute(AI_ATTRIBUTION_ATTRIBUTIONS_WRITE_SCOPE),
} as const;

export type AttributionUserRoute = keyof typeof ATTRIBUTION_UTS_ROUTES;

/** One user gate per isolate: it holds the verifier whose key set and feed copy it reuses. */
export const attributionUserGate = createUtsUserGate({
  audience: AI_ATTRIBUTION_AUDIENCE,
  routes: ATTRIBUTION_UTS_ROUTES,
});

/**
 * The UTS settings of the user routes. A deployment without the feed binding answers 500 rather
 * than admitting a token it cannot verify (the gate fails closed).
 */
export type AttributionUserBearerEnv = Pick<Env, 'ENVIRONMENT'> &
  StsFeedEnv & {
    UTS_FEED?: UtsFeedBinding;
  };

function userBearerEnv(env: AttributionUserBearerEnv): UserBearerEnv {
  return {
    environment: env.ENVIRONMENT,
    feed: env.UTS_FEED,
    feedAuth: stsFeedAuthFromEnv(env, env.ENVIRONMENT, 'kilo-ai-attribution'),
  };
}

/**
 * `GET /.well-known/oauth-protected-resource` for both credential families. The admin STS receiver
 * serves its own document at this one path and every UTS challenge names it too, so a deployment
 * admitting both must publish one document naming both issuers and both scope sets. With UTS off,
 * or with UTS configured for another resource, the STS answer passes through untouched.
 */
export async function attributionProtectedResourceMetadata(
  env: AttributionUserBearerEnv,
  sts: Response | null
): Promise<Response | null> {
  return await mergeProtectedResourceMetadata(
    sts,
    attributionUserGate.metadata(userBearerEnv(env))
  );
}

/**
 * Validates a Kilo API JWT token, asserting it carries organization claims.
 */
export async function validateKiloToken(
  authHeader: string | null,
  secret: string
): Promise<
  | ({ success: true; token: string } & Pick<
      OrganizationJWTPayload,
      'organizationId' | 'organizationRole' | 'kiloUserId' | 'apiTokenPepper'
    >)
  | { success: false; error: string }
> {
  const token = extractBearerToken(authHeader);
  if (!token) {
    return { success: false, error: 'Missing or malformed Authorization header' };
  }

  try {
    const raw = await verifyKiloTokenForResource(token, secret, {
      audience: AI_ATTRIBUTION_AUDIENCE,
      mode: 'allow-legacy',
    });
    const payload = OrganizationJWTPayload.parse(raw);

    return {
      success: true,
      kiloUserId: payload.kiloUserId,
      token,
      organizationId: payload.organizationId,
      organizationRole: payload.organizationRole,
      apiTokenPepper: payload.apiTokenPepper,
    };
  } catch {
    return { success: false, error: 'Invalid or expired token' };
  }
}

/**
 * Names the UTS contract of the route it is mounted on, so the bearer middleware verifies the exact
 * scope that route needs. Registered before the bearer middleware; a route without one stays
 * legacy-only.
 */
export function selectUtsUserRoute(route: AttributionUserRoute): MiddlewareHandler<HonoContext> {
  return createMiddleware<HonoContext>((c, next) => {
    c.set('uts_route', route);
    return next();
  });
}

/**
 * Hono middleware for authenticating requests with Kilo API tokens, or, on a route with a UTS
 * contract and a deployment that accepts UTS, with a verified UTS access token. It sets the claimed
 * identity on the context; the separate identity middleware decides whether that claim may act, so
 * a route can charge its budgets before that lookup. `gate` is the module's own; tests pass one
 * built on their own fixture keys.
 */
export function createAuthMiddleware(
  gate: UtsUserGate<AttributionUserRoute> = attributionUserGate
): MiddlewareHandler<HonoContext> {
  return createMiddleware<HonoContext>(async (c, next) => {
    const authHeader = c.req.header('Authorization') ?? null;
    const presented = extractBearerToken(authHeader);
    const utsRoute = c.get('uts_route');
    if (utsRoute !== undefined) {
      const ctx = honoExecutionCtx(c);
      const decision = await gate.decide(presented, userBearerEnv(c.env), utsRoute, promise =>
        ctx?.waitUntil(promise)
      );

      if (decision.kind === 'refused') {
        logger.warn('Authentication refused', {
          ...traceLogFields(currentTraceContext()),
          route: utsRoute,
          status: decision.response.status,
          reason: decision.reason,
        });
        return decision.response;
      }

      if (decision.kind === 'uts') {
        const organizationId = decision.caller.org;
        // The route contract requires an organization, so the gate refuses a token without one;
        // this keeps the context's organization a string.
        if (organizationId === null) {
          return c.json({ success: false, error: 'Access denied' }, 403);
        }

        c.set('credential_kind', 'uts');
        c.set('user_id', decision.caller.userId);
        c.set('organization_id', organizationId);
        c.set('token_pepper', undefined);
        c.set('uts_amr', decision.claims.amr);
        c.set('uts_interactive', isInteractiveUserUtsGrant(decision.claims));
        c.set('uts_token_org', decision.claims.org);
        c.set('uts_sso_org', decision.claims.sso_org);
        if (presented !== null) c.set('token', presented);

        logger.info('Request authenticated', {
          ...traceLogFields(currentTraceContext()),
          userId: decision.caller.userId,
          organizationId,
          clientId: decision.caller.clientId,
          route: utsRoute,
        });

        return next();
      }
    }

    const result = await validateKiloToken(
      authHeader,
      await readAiAttributionSecret(c.env, 'NEXTAUTH_SECRET', honoExecutionCtx(c))
    );

    if (!result.success) {
      logger.warn('Authentication failed', {
        ...traceLogFields(currentTraceContext()),
        error: result.error,
      });
      return c.json({ success: false, error: result.error }, 401);
    }

    c.set('credential_kind', 'legacy');
    c.set('user_id', result.kiloUserId);
    c.set('token', result.token);
    c.set('organization_id', result.organizationId);
    c.set('organization_role', result.organizationRole);
    c.set('token_pepper', result.apiTokenPepper);

    logger.info('Request authenticated', {
      ...traceLogFields(currentTraceContext()),
      userId: result.kiloUserId,
      organizationId: result.organizationId,
      organizationRole: result.organizationRole,
    });

    return next();
  });
}

export const authMiddleware = createAuthMiddleware();

/**
 * Hono middleware that admits a verified claim only while the identity it names still acts
 * for the organization it names.
 */
export function createIdentityMiddleware(
  checkIdentity: AttributionIdentityCheck = checkIdentityInDatabase
): MiddlewareHandler<HonoContext> {
  return createMiddleware<HonoContext>(async (c, next) => {
    const credential = c.get('credential_kind');
    const kiloUserId = c.get('user_id');
    const organizationId = c.get('organization_id');
    const claims: AttributionIdentityClaims =
      credential === 'uts'
        ? {
            credential,
            kiloUserId,
            organizationId,
            amr: c.get('uts_amr'),
            interactive: c.get('uts_interactive') === true,
            tokenOrganizationId: c.get('uts_token_org'),
            ssoOrganizationId: c.get('uts_sso_org'),
          }
        : {
            credential,
            kiloUserId,
            organizationId,
            apiTokenPepper: c.get('token_pepper'),
          };
    // The pepper is a stored secret, so it stays out of every log line.
    const loggedClaims = { kiloUserId, organizationId };

    let verdict: AttributionIdentityVerdict;
    try {
      verdict = await checkIdentity(c.env, claims);
    } catch (error) {
      logger.error('Account check failed', {
        ...traceLogFields(currentTraceContext()),
        ...loggedClaims,
        error: error instanceof Error ? error.message : String(error),
      });
      return c.json({ success: false, error: 'Account checks are temporarily unavailable' }, 503, {
        'retry-after': String(ACCOUNT_CHECK_RETRY_AFTER_SECONDS),
        'cache-control': 'no-store',
      });
    }

    if (!verdict.admitted) {
      logger.warn('Attribution identity refused', {
        ...traceLogFields(currentTraceContext()),
        ...loggedClaims,
        reason: verdict.refusal,
      });
      if (verdict.refusal === 'credential_stale') {
        return c.json({ success: false, error: 'Invalid or expired token' }, 401);
      }
      if (verdict.refusal === 'sso_required') {
        return c.json({ success: false, error: 'sso_required' }, 403, {
          'cache-control': 'no-store',
        });
      }
      return c.json({ success: false, error: 'Access denied' }, 403);
    }

    // A legacy token names the role it was minted with; a UTS token names none, so the live
    // membership role is the one the route reports.
    if (credential === 'uts') c.set('organization_role', verdict.organizationRole);

    return next();
  });
}

export const identityMiddleware = createIdentityMiddleware();
