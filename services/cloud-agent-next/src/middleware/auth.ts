import { createMiddleware } from 'hono/factory';
import type { Context, Next } from 'hono';
import { decodeJwt } from 'jose';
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

/** The personal or organization-bound route name for one forwarded operation. */
function operationRouteName(
  operation: 'sessions.read' | 'sessions.write',
  organization: boolean
): keyof typeof kiloApiOperationRoutes {
  return organization ? `${operation}.org` : operation;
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
 * The Web receivers forward the caller's `kilo-api` grant, not a Worker token. These are the only
 * two `kilo-api` scopes the Worker admits, and only on the Cloud Agent procedures they name; every
 * other route stays on the `cloud-agent-next` gate.
 */
const kiloApiOperationRoutes = {
  'sessions.read': operationRoute('kilo-api:cloud-agent.sessions.read', 'forbidden'),
  'sessions.write': operationRoute('kilo-api:cloud-agent.sessions.write', 'forbidden'),
  'sessions.read.org': operationRoute('kilo-api:cloud-agent.sessions.read', 'required'),
  'sessions.write.org': operationRoute('kilo-api:cloud-agent.sessions.write', 'required'),
} as const satisfies Record<string, UtsUserRoute>;

const kiloApiOperationGate = createUtsUserGate({
  audience: 'kilo-api',
  routes: kiloApiOperationRoutes,
});

/** The write procedures a forwarded `kilo-api` grant may run. */
const KILO_API_WRITE_PROCEDURES: ReadonlySet<string> = new Set([
  'initiateFromPreparedSession',
  'sendMessageV2',
  'answerQuestion',
  'answerPermission',
  'interruptSession',
  'rejectQuestion',
]);

const utsAudienceClaims = z.object({ aud: z.union([z.string(), z.array(z.string())]).optional() });

/** The (unverified) audience that selects the gate; verification stays in the gate. */
function utsTokenAudience(token: string): string | undefined {
  try {
    const parsed = utsAudienceClaims.safeParse(decodeJwt(token));
    if (!parsed.success) return undefined;
    const { aud } = parsed.data;
    return typeof aud === 'string' ? aud : aud?.length === 1 ? aud[0] : undefined;
  } catch {
    return undefined;
  }
}

const utsScopeClaims = z.object({ scope: z.string() });

/** The scope a `kilo-api` grant names; the gate verifies it, this only selects the route. */
function utsTokenScope(token: string): string | undefined {
  try {
    const parsed = utsScopeClaims.safeParse(decodeJwt(token));
    return parsed.success ? parsed.data.scope : undefined;
  } catch {
    return undefined;
  }
}

const utsOrganizationClaims = z.object({ org: z.uuid().optional() });

/** The signed organization a `kilo-api` grant names, or undefined for a personal one. */
function utsTokenOrganization(token: string): string | undefined {
  try {
    const parsed = utsOrganizationClaims.safeParse(decodeJwt(token));
    return parsed.success ? parsed.data.org : undefined;
  } catch {
    return undefined;
  }
}

const pendingInteractionsRead = {
  scope: 'cloud-agent-next:pending-interactions.read',
  requiresSession: true,
  org: 'forbidden',
} as const;

const allocationOffersRead = {
  scope: 'cloud-agent-next:allocation-offers.read',
  requiresSession: true,
  org: 'required',
} as const;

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
  routes: { getPendingInteractions: pendingInteractionsRead },
});

const allocationOffersReaderGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: { getSandboxSelectionOptions: allocationOffersRead },
});

/** The scopes this deployment dispatches, so the metadata advertises only what a token can use. */
function readerMetadataGate(env: HonoContext['Bindings']) {
  const routes: Record<string, UtsUserRoute> = {
    'sessions.read': cloudAgentOperationRoutes['sessions.read'],
    'sessions.read.org': cloudAgentOperationRoutes['sessions.read.org'],
  };
  if (env.UTS_PENDING_INTERACTIONS_READ_ACCEPT === 'true') {
    routes.getPendingInteractions = pendingInteractionsRead;
  }
  if (env.UTS_ALLOCATION_OFFERS_READ_ACCEPT === 'true') {
    routes.getSandboxSelectionOptions = allocationOffersRead;
  }
  return createUtsUserGate({ audience: 'cloud-agent-next', routes });
}

function sessionReaderEnv(env: HonoContext['Bindings']): UserBearerEnv {
  return { mode: env.USER_BEARER_ACCEPT, environment: env.ENVIRONMENT, feed: env.UTS_FEED };
}

export function sessionReaderResourceMetadata(c: Context<HonoContext>) {
  const response = readerMetadataGate(c.env).metadata(sessionReaderEnv(c.env));
  return response.status === 404 ? c.notFound() : response;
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
      const utsEnabled = acceptance !== null && acceptance.uts;
      const token = extractBearerToken(authHeader ?? null);
      // A deployment that does not accept UTS keeps the legacy path untouched: it never classifies
      // the bearer family nor validates the organization header.
      const family = utsEnabled && token !== null ? userBearerFamily(token) : null;
      // Only these exact, single GET paths may carry a scoped user identity into tRPC.
      const rawRequestOrg = utsEnabled ? c.req.header(ORGANIZATION_ID_HEADER) : undefined;
      const requestOrg =
        rawRequestOrg === undefined ? undefined : canonicalOrganizationId(rawRequestOrg);
      if (utsEnabled && rawRequestOrg !== undefined && requestOrg === null && family === 'uts') {
        return buildTrpcErrorResponse(400, 'Invalid organization id', procedureName ?? undefined);
      }
      const readRoute = readRouteOf(pathname, c.env, requestOrg ?? undefined);
      const pendingInteractionsReadRoute =
        pathname === '/trpc/getPendingInteractions' &&
        c.env.UTS_PENDING_INTERACTIONS_READ_ACCEPT === 'true';
      const offersRead =
        pathname === '/trpc/getSandboxSelectionOptions' &&
        c.env.UTS_ALLOCATION_OFFERS_READ_ACCEPT === 'true';
      const audience = family === 'uts' && token !== null ? utsTokenAudience(token) : undefined;
      const signedOrg =
        family === 'uts' && token !== null ? utsTokenOrganization(token) : undefined;
      // A forwarded `kilo-api` grant names its organization, or is personal and follows the
      // request's organization through the handler's membership and ownership checks.
      const kiloApiReadOperation =
        c.req.method === 'GET' && readRoute !== null ? 'sessions.read' : null;
      const kiloApiWriteOperation =
        c.req.method === 'POST' &&
        procedureName !== null &&
        KILO_API_WRITE_PROCEDURES.has(procedureName)
          ? 'sessions.write'
          : null;
      const kiloApiOperation =
        audience === 'kilo-api' ? (kiloApiWriteOperation ?? kiloApiReadOperation) : null;
      // A write grant may read the session it wrote to. The handler's ownership check limits the
      // read to that caller's session, and the grant widens to no other operation.
      const kiloApiBaseRoute: 'sessions.read' | 'sessions.write' | null =
        kiloApiOperation === 'sessions.read' &&
        token !== null &&
        utsTokenScope(token) === 'kilo-api:cloud-agent.sessions.write'
          ? 'sessions.write'
          : kiloApiOperation;
      if (audience === 'kilo-api' && kiloApiBaseRoute !== null && signedOrg !== undefined) {
        if (requestOrg !== undefined && requestOrg !== signedOrg) {
          return buildTrpcErrorResponse(
            403,
            'Organization does not match the credential',
            procedureName ?? undefined
          );
        }
      }
      const kiloApiRoute =
        kiloApiBaseRoute === null
          ? null
          : operationRouteName(kiloApiBaseRoute, signedOrg !== undefined);
      const kiloApiRequestOrg = kiloApiRoute?.endsWith('.org') ? signedOrg : undefined;
      const utsOrganization = signedOrg ?? requestOrg ?? undefined;
      if (
        (acceptance === null || acceptance.uts) &&
        (kiloApiRoute !== null ||
          (c.req.method === 'GET' &&
            (readRoute !== null || pendingInteractionsReadRoute || offersRead)))
      ) {
        const env = sessionReaderEnv(c.env);
        const waitUntil = (promise: Promise<unknown>) => executionCtx?.waitUntil(promise);
        const decision =
          kiloApiRoute !== null
            ? await kiloApiOperationGate.decide(
                token,
                env,
                kiloApiRoute,
                waitUntil,
                kiloApiRequestOrg
              )
            : offersRead
              ? await allocationOffersReaderGate.decide(
                  token,
                  env,
                  'getSandboxSelectionOptions',
                  waitUntil
                )
              : readRoute !== null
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
        if (decision.kind === 'refused') {
          logger
            .withFields({ reason: decision.reason })
            .warn('Session reader authentication refused');
          return sessionReaderRefusal(decision.response, procedureName ?? undefined);
        }
        if (decision.kind === 'uts') {
          // Keep the current app account check even while a block propagates to the UTS feed.
          const { userId, org } = decision.caller;
          const account = await findKiloUserPepper(c.env.HYPERDRIVE.connectionString, userId);
          if (!account || account.blocked) {
            return buildTrpcErrorResponse(
              401,
              'Invalid or expired token',
              procedureName ?? undefined
            );
          }
          if (offersRead) {
            if (org === null) {
              return buildTrpcErrorResponse(
                403,
                'Offers access denied',
                procedureName ?? undefined
              );
            }
            c.set('utsAllocationOffersUserId', userId);
            c.set('utsAllocationOffersOrganizationId', org);
          } else {
            // The handlers act for this user. The UTS token is never ctx.authToken: it is not a
            // Kilo credential, and code that verifies one must not receive it.
            c.set('userId', userId);
            c.set('utsSessionReaderUserId', userId);
            if (utsOrganization !== undefined) {
              c.set('utsSessionReaderOrganizationId', utsOrganization);
            }
          }
          return next();
        }
      }

      // Once this deployment accepts UTS, a UTS credential is accepted only by a route in the gate:
      // never read the legacy secret or run the legacy verifier for one. `uts-only` refuses every
      // other bearer the same way. `legacy-only` keeps its byte-identical legacy path.
      if (acceptance !== null && ((acceptance.uts && family === 'uts') || !acceptance.legacy)) {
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
