import { createMiddleware } from 'hono/factory';
import type { Context, Next } from 'hono';
import { z } from 'zod';
import { extractBearerToken } from '@kilocode/worker-utils';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import {
  createUtsUserGate,
  userBearerAcceptance,
  userBearerFamily,
  type UserBearerEnv,
  type UtsUserRoute,
} from '@kilocode/worker-uts-auth';
import type { HonoContext } from '../hono-context.js';
import { readCloudAgentNextSecret } from '../secrets.js';
import { requestContext } from '../request-context.js';
import { validateKiloToken } from '../validate-kilo-token.js';
import { logger } from '../logger.js';
import { buildTrpcErrorResponse } from '../trpc-error.js';
import { extractProcedureName } from '../balance-validation.js';
import { isCloudAgentManagementPath } from '../cloud-agent-child-management.js';

/** The organization a request names, the same header the Web API reads. */
const ORGANIZATION_ID_HEADER = 'x-kilocode-organizationid';

function operationRoute(scope: string, org: 'forbidden' | 'required'): UtsUserRoute {
  return { scope, requiresSession: true, org };
}

/**
 * One route per Cloud Agent control operation, and one for its organization-bound call. The
 * control-token exchange mints exactly one of these scopes per request; a personal token names no
 * organization, an organization-bound one names the request's organization.
 */
const cloudAgentOperationRoutes = {
  'sessions.read': operationRoute('cloud-agent-next:sessions.read', 'forbidden'),
  'sessions.write': operationRoute('cloud-agent-next:sessions.write', 'forbidden'),
  'sessions.terminal': operationRoute('cloud-agent-next:sessions.terminal', 'forbidden'),
  'sessions.preview': operationRoute('cloud-agent-next:sessions.preview', 'forbidden'),
  'sessions.delete': operationRoute('cloud-agent-next:sessions.delete', 'forbidden'),
  'sessions.read.org': operationRoute('cloud-agent-next:sessions.read', 'required'),
  'sessions.write.org': operationRoute('cloud-agent-next:sessions.write', 'required'),
  'sessions.terminal.org': operationRoute('cloud-agent-next:sessions.terminal', 'required'),
  'sessions.preview.org': operationRoute('cloud-agent-next:sessions.preview', 'required'),
  'sessions.delete.org': operationRoute('cloud-agent-next:sessions.delete', 'required'),
} as const satisfies Record<string, UtsUserRoute>;

const cloudAgentOperationGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: cloudAgentOperationRoutes,
});

/**
 * The read route a verified UTS identity may take today, and the organization the request names.
 * A named organization selects the organization-bound route, so the token's `org` must equal it.
 * Each later operation adds its own procedures here as its handler learns the verified identity.
 */
function readRouteOf(
  pathname: string,
  env: HonoContext['Bindings'],
  requestOrg: string | undefined
): { route: 'sessions.read' | 'sessions.read.org'; requestOrg?: string } | null {
  const isRead =
    pathname === '/trpc/getSession' ||
    (pathname === '/trpc/getPreparationAttempts' && env.UTS_PREPARATION_READ_ACCEPT === 'true');
  if (!isRead) return null;
  return requestOrg === undefined
    ? { route: 'sessions.read' }
    : { route: 'sessions.read.org', requestOrg };
}

/** A canonical lowercase organization id, or null when `value` is not one. */
function canonicalOrganizationId(value: string): string | null {
  const parsed = z.uuid().safeParse(value.toLowerCase());
  return parsed.success ? parsed.data : null;
}

const pendingInteractionsReaderGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: {
    getPendingInteractions: {
      scope: 'cloud-agent-next:pending-interactions.read',
      requiresSession: true,
      org: 'forbidden',
    },
  },
});

function sessionReaderEnv(env: HonoContext['Bindings']): UserBearerEnv {
  return { mode: env.USER_BEARER_ACCEPT, environment: env.ENVIRONMENT, feed: env.UTS_FEED };
}

export async function sessionReaderResourceMetadata(c: Context<HonoContext>) {
  const enabledScopes = new Set(['cloud-agent-next:sessions.read']);
  if (c.env.UTS_PENDING_INTERACTIONS_READ_ACCEPT === 'true') {
    enabledScopes.add('cloud-agent-next:pending-interactions.read');
  }
  const response = cloudAgentOperationGate.metadata(sessionReaderEnv(c.env));
  if (response.status === 404) return c.notFound();
  const body = (await response.json()) as { scopes_supported?: unknown };
  const scopes = Array.isArray(body.scopes_supported)
    ? body.scopes_supported.filter(
        (scope): scope is string => typeof scope === 'string' && enabledScopes.has(scope)
      )
    : [];
  return Response.json(
    { ...body, scopes_supported: scopes },
    { status: 200, headers: { 'cache-control': 'public, max-age=300' } }
  );
}

function sessionReaderRefusal(refusal: Response, procedure: string | undefined): Response {
  const { status } = refusal;
  const message =
    status === 503
      ? 'Authentication is temporarily unavailable'
      : status === 500
        ? 'Authentication is misconfigured'
        : status === 403
          ? 'Session access denied'
          : 'Invalid or expired token';
  const response = buildTrpcErrorResponse(status, message, procedure);
  for (const header of ['cache-control', 'www-authenticate', 'retry-after']) {
    const value = refusal.headers.get(header);
    if (value !== null) response.headers.set(header, value);
  }
  return response;
}

export const authMiddleware = createMiddleware<HonoContext>(
  async (c: Context<HonoContext>, next: Next) => {
    const authHeader = c.req.header('authorization');
    const executionCtx = requestContext(c);
    const pathname = new URL(c.req.url).pathname;
    const procedureName = extractProcedureName(pathname);
    const cloudAgentAuthorityAllowed =
      procedureName === 'prepareSession' ||
      (procedureName !== null && isCloudAgentManagementPath(procedureName));
    let result: Awaited<ReturnType<typeof validateKiloToken>>;
    try {
      const mode = c.env.USER_BEARER_ACCEPT;
      const acceptance = userBearerAcceptance(mode);
      const token = extractBearerToken(authHeader ?? null);
      const family = token === null ? null : userBearerFamily(token);
      // Only these exact, single GET paths may carry a scoped user identity into tRPC.
      const rawRequestOrg = c.req.header(ORGANIZATION_ID_HEADER);
      const requestOrg =
        rawRequestOrg === undefined ? undefined : canonicalOrganizationId(rawRequestOrg);
      if (rawRequestOrg !== undefined && requestOrg === null && family === 'uts') {
        return buildTrpcErrorResponse(400, 'Invalid organization id', procedureName ?? undefined);
      }
      const readRoute = readRouteOf(pathname, c.env, requestOrg ?? undefined);
      const pendingInteractionsRead =
        pathname === '/trpc/getPendingInteractions' &&
        c.env.UTS_PENDING_INTERACTIONS_READ_ACCEPT === 'true';
      if (
        (acceptance === null || acceptance.uts) &&
        c.req.method === 'GET' &&
        (readRoute !== null || pendingInteractionsRead)
      ) {
        const env = sessionReaderEnv(c.env);
        const waitUntil = (promise: Promise<unknown>) => executionCtx?.waitUntil(promise);
        const decision =
          readRoute !== null
            ? await cloudAgentOperationGate.decide(
                token,
                env,
                readRoute.route,
                waitUntil,
                readRoute.requestOrg
              )
            : await pendingInteractionsReaderGate.decide(
                token,
                env,
                'getPendingInteractions',
                waitUntil
              );
        const refusedProcedure = procedureName ?? undefined;
        if (decision.kind === 'refused') {
          logger
            .withFields({ reason: decision.reason })
            .warn('Session reader authentication refused');
          return sessionReaderRefusal(decision.response, refusedProcedure);
        }
        if (decision.kind === 'uts') {
          // Keep the current app account check even while a block propagates to the UTS feed.
          const { userId, org } = decision.caller;
          const account = await findKiloUserPepper(c.env.HYPERDRIVE.connectionString, userId);
          if (!account || account.blocked) {
            return buildTrpcErrorResponse(401, 'Invalid or expired token', refusedProcedure);
          }
          c.set('utsSessionReaderUserId', userId);
          if (org !== null) c.set('utsSessionReaderOrganizationId', org);
          return next();
        }
      }

      // A UTS credential is accepted only by a route in the gate: never read the legacy secret or
      // run the legacy verifier for one, and never let `uts-only` fall back to a legacy bearer.
      if (acceptance !== null && (family === 'uts' || !acceptance.legacy)) {
        logger.withFields({ reason: 'not_admitted' }).warn('Scoped token refused');
        return buildTrpcErrorResponse(401, 'Invalid or expired token', procedureName ?? undefined);
      }

      const nextAuthSecret = await readCloudAgentNextSecret(
        c.env,
        'NEXTAUTH_SECRET',
        executionCtx
      ).catch(() => null);
      result = await validateKiloToken(authHeader ?? null, {
        secret: nextAuthSecret,
        connectionString: c.env.HYPERDRIVE.connectionString,
        ...(cloudAgentAuthorityAllowed ? { allowCloudAgentAuthority: true } : {}),
      });
    } catch (error) {
      // A failed credential lookup (e.g. a database outage) is not an invalid credential.
      logger
        .withFields({ error: error instanceof Error ? error.message : String(error) })
        .error('Authentication check unavailable');
      return buildTrpcErrorResponse(
        503,
        'Authentication is temporarily unavailable',
        procedureName ?? undefined
      );
    }

    if (!result.success) {
      logger.withFields({ error: result.error }).warn('Authentication failed');
      return buildTrpcErrorResponse(401, result.error, procedureName ?? undefined);
    }

    if (result.cloudAgentAuthority && !cloudAgentAuthorityAllowed) {
      return buildTrpcErrorResponse(403, 'Cloud Agent authority only permits scoped procedures');
    }

    c.set('userId', result.userId);
    c.set('authToken', result.token);
    if (result.cloudAgentAuthority) c.set('cloudAgentAuthority', result.cloudAgentAuthority);
    if (result.botId) {
      c.set('botId', result.botId);
    }

    await next();
  }
);
