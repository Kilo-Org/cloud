import { createMiddleware } from 'hono/factory';
import type { Context, Next } from 'hono';
import { decodeJwt } from 'jose';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { extractBearerToken } from '@kilocode/worker-utils';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  orgPendingInteractionsGrant,
} from '@kilocode/uts-contracts';
import { MAX_AUTHORIZATION_LENGTH } from '@kilocode/verify';
import { UTS_AUTOMATION_REQUEST_HEADER } from '@kilocode/uts-contracts';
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
import {
  INTERNAL_API_KEY_HEADER,
  ORG_PENDING_INTERACTIONS_FORWARD,
  verifyServiceToken,
} from '../internal-service-auth.js';
import { buildTrpcErrorResponse } from '../trpc-error.js';
import { extractProcedureName } from '../balance-validation.js';
import { isCloudAgentManagementPath } from '../cloud-agent-child-management.js';
import {
  verifyAutomationWorkGrant,
  verifyBotWorkGrant,
  type BotWorkGrant,
} from '../bot-work-grant.js';
import {
  PERSONAL_ENVIRONMENT_BUILD_READ_PATHS,
  PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE,
} from '../environment-build/personal-read.js';
import { kiloApiWriteSessionKey } from '../uts-write-procedures.js';
import { WORKTREE_CHAT_SCOPE } from '@kilocode/worker-utils/worktree-runtime-grant';
import { createWorktreeChatAdmission } from '../worktree-chat-admission.js';
import {
  admitPersonalRuntimeControl,
  personalRuntimeControlRoutes,
} from '../personal-runtime-control.js';
import { hostedCliAuth } from './hosted-cli-auth.js';

/** The organization a request names, the same header the Web API reads. */
const ORGANIZATION_ID_HEADER = 'x-kilocode-organizationid';

function operationRoute(scope: string, org: 'forbidden' | 'required'): UtsUserRoute {
  return { scope, requiresSession: true, org };
}

/** The personal or organization-bound route name for one forwarded operation. */
function operationRouteName(
  operation: 'sessions.read' | 'sessions.write' | 'sessions.prepare',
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
  // Preparation is the one write with no session yet; it carries the same write grant and the
  // Worker records the credential for the session it creates.
  'sessions.prepare': operationRoute('kilo-api:cloud-agent.sessions.write', 'forbidden'),
  'sessions.read.org': operationRoute('kilo-api:cloud-agent.sessions.read', 'required'),
  'sessions.write.org': operationRoute('kilo-api:cloud-agent.sessions.write', 'required'),
  'sessions.prepare.org': operationRoute('kilo-api:cloud-agent.sessions.write', 'required'),
  // The effectful personal hydrator. Its own authority, never the passive read scope.
  'sessions.history.hydrate': operationRoute(
    'kilo-api:cloud-agent.session-history.hydrate',
    'forbidden'
  ),
} as const satisfies Record<string, UtsUserRoute>;

const kiloApiOperationGate = createUtsUserGate({
  audience: 'kilo-api',
  routes: kiloApiOperationRoutes,
});

const orgPendingInteractionsGate = createUtsUserGate({
  audience: 'kilo-api',
  routes: {
    mobile: {
      ...operationRoute(KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE, 'required'),
      authorizeCaller: claims => orgPendingInteractionsGrant(claims) !== null,
    },
    mcp: {
      ...operationRoute(KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE, 'required'),
      authorizeCaller: claims => orgPendingInteractionsGrant(claims) !== null,
    },
  },
});

const routingClaims = z.object({
  aud: z.union([z.string(), z.array(z.string())]).optional(),
  org: z.uuid().optional(),
  scope: z.string().optional(),
});

function readRoutingClaims(token: string) {
  try {
    const payload = decodeJwt(token);
    const { aud } = payload;
    const parsed = routingClaims.safeParse(payload);
    return {
      audienceHint:
        typeof aud === 'string' ? aud : Array.isArray(aud) && aud.length === 1 ? aud[0] : undefined,
      claims: parsed.success ? parsed.data : undefined,
    };
  } catch {
    return undefined;
  }
}

const pendingInteractionsRead = {
  scope: 'cloud-agent-next:pending-interactions.read',
  requiresSession: true,
  org: 'forbidden',
} as const;

const previewOptionsRead = {
  scope: 'cloud-agent-next:preview-options.read',
  requiresSession: true,
  org: 'forbidden',
} as const;

const orgMessageResultRead = {
  scope: 'cloud-agent-next:org-message-result.read',
  requiresSession: true,
  org: 'required',
} as const;

const allocationOffersRead = {
  scope: 'cloud-agent-next:allocation-offers.read',
  requiresSession: true,
  org: 'required',
} as const;

const personalMessageResultRead = {
  scope: 'cloud-agent-next:message-result.read',
  requiresSession: true,
  org: 'forbidden',
} as const;

/** Effectful: a first page imports the session's stored history before it is read. */
const personalSessionHistoryHydrate = {
  scope: 'cloud-agent-next:session-history.hydrate',
  requiresSession: true,
  org: 'forbidden',
} as const;

const soleWorktreeDelete = {
  scope: 'cloud-agent-next:worktrees.delete-sole-session',
  requiresSession: true,
  org: 'forbidden',
} as const;

const personalDeleteRoutes = {
  deleteSession: cloudAgentOperationRoutes['sessions.delete'],
  deleteHostedWorkspaceSession: {
    scope: 'cloud-agent-next:hosted-workspace-sessions.delete-personal',
    requiresSession: true,
    org: 'forbidden',
  },
} as const satisfies Record<string, UtsUserRoute>;

const personalDeleteGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: personalDeleteRoutes,
});

function personalDeleteRouteEnabled(
  env: HonoContext['Bindings'],
  route: keyof typeof personalDeleteRoutes
) {
  return (
    env.USER_BEARER_ACCEPT === 'legacy-and-uts' &&
    (route === 'deleteSession'
      ? env.UTS_SESSION_DELETE_ACCEPT === 'true'
      : env.UTS_HOSTED_WORKSPACE_DELETE_ACCEPT === 'true')
  );
}

const personalEnvironmentBuildRead = {
  scope: PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE,
  requiresSession: true,
  org: 'forbidden',
} as const;
const environmentBuildReaderRoutes = {
  getEnvironmentBuildStatus: personalEnvironmentBuildRead,
  getEnvironmentBuildLogs: personalEnvironmentBuildRead,
};
const environmentBuildReaderGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: environmentBuildReaderRoutes,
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
    pathname === '/trpc/getSandboxStatus' ||
    pathname === '/trpc/getWorktreeChanges' ||
    pathname === '/trpc/getWorktreeFile' ||
    pathname === '/trpc/listPreviewServices' ||
    pathname === '/trpc/getWorkspaceSnapshotRecovery' ||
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

const previewOptionsReaderGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: { getPreviewOptions: previewOptionsRead },
});

const orgMessageResultReaderGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: { getMessageResult: orgMessageResultRead },
});

const allocationOffersReaderGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: { getSandboxSelectionOptions: allocationOffersRead },
});

const personalMessageResultReaderGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: {
    getMessageResult: personalMessageResultRead,
    getSessionMessagesPage: personalSessionHistoryHydrate,
  },
});

const soleWorktreeDeleteReaderGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: { deleteWorktree: soleWorktreeDelete },
});

/**
 * A worktree chat create is a browser launch: the Web BFF mints this one exact scope for the
 * current browser session, personal or bound to the source session's organization. The Worker
 * admits it under `UTS_WORKTREE_CHAT_ACCEPT` and seals the destination runtime authority from
 * the verified caller, so the browser admission never becomes a Kilo credential.
 */
const worktreeChatCreateRoutes = {
  personal: {
    scope: WORKTREE_CHAT_SCOPE,
    requiresSession: true,
    org: 'forbidden',
  },
  organization: {
    scope: WORKTREE_CHAT_SCOPE,
    requiresSession: true,
    org: 'required',
  },
} as const satisfies Record<string, UtsUserRoute>;
const worktreeChatCreateGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: worktreeChatCreateRoutes,
});

function acceptsSoleWorktreeDelete(env: HonoContext['Bindings']): boolean {
  return (
    env.UTS_SOLE_WORKTREE_DELETE_ACCEPT === 'true' && env.USER_BEARER_ACCEPT === 'legacy-and-uts'
  );
}

/** The scopes this deployment dispatches, so the metadata advertises only what a token can use. */
function readerMetadataGate(env: HonoContext['Bindings']) {
  const routes: Record<string, UtsUserRoute> = {
    'sessions.read': cloudAgentOperationRoutes['sessions.read'],
    'sessions.read.org': cloudAgentOperationRoutes['sessions.read.org'],
  };
  if (env.UTS_PENDING_INTERACTIONS_READ_ACCEPT === 'true') {
    routes.getPendingInteractions = pendingInteractionsRead;
  }
  if (env.UTS_PREVIEW_OPTIONS_READ_ACCEPT === 'true') {
    routes.getPreviewOptions = previewOptionsRead;
  }
  if (env.UTS_ORG_MESSAGE_RESULT_READ_ACCEPT === 'true') {
    routes.getMessageResult = orgMessageResultRead;
  }
  if (env.UTS_ENVIRONMENT_BUILD_READ_ACCEPT === 'true') {
    Object.assign(routes, environmentBuildReaderRoutes);
  }
  if (env.UTS_ALLOCATION_OFFERS_READ_ACCEPT === 'true') {
    routes.getSandboxSelectionOptions = allocationOffersRead;
  }
  if (env.UTS_MESSAGE_RESULT_READ_ACCEPT === 'true') {
    routes.personalMessageResult = personalMessageResultRead;
  }
  if (env.UTS_SESSION_HISTORY_HYDRATE_ACCEPT === 'true') {
    routes.getSessionMessagesPage = personalSessionHistoryHydrate;
  }
  if (acceptsSoleWorktreeDelete(env)) {
    routes.deleteWorktree = soleWorktreeDelete;
  }
  if (env.UTS_WORKTREE_CHAT_ACCEPT === 'true') {
    routes.worktreeChatCreatePersonal = worktreeChatCreateRoutes.personal;
    routes.worktreeChatCreateOrganization = worktreeChatCreateRoutes.organization;
  }
  if (env.UTS_PERSONAL_RUNTIME_CONTROL_ACCEPT === 'true') {
    Object.assign(routes, personalRuntimeControlRoutes);
  }
  for (const route of ['deleteSession', 'deleteHostedWorkspaceSession'] as const) {
    if (personalDeleteRouteEnabled(env, route)) routes[route] = personalDeleteRoutes[route];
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
    const url = new URL(c.req.url);
    const { pathname } = url;
    const procedureName = extractProcedureName(pathname);
    const bearer = extractBearerToken(authHeader ?? null);
    if (
      c.env.UTS_AUTOMATION_WORK_GRANT_ACCEPT === 'true' &&
      bearer &&
      userBearerFamily(bearer) === 'uts'
    ) {
      const phase =
        c.req.method === 'GET' &&
        !url.searchParams.has('batch') &&
        pathname === '/trpc/getAnalysisCreditAdmission'
          ? 'credit'
          : c.req.method === 'POST' && url.search === ''
            ? pathname === '/trpc/prepareSession'
              ? 'prepare'
              : pathname === '/trpc/initiateFromKilocodeSessionV2'
                ? 'initiate'
                : pathname === '/trpc/sendMessageV2' || pathname === '/trpc/updateSession'
                  ? 'continue'
                  : pathname === '/trpc/getSessionHealth'
                    ? 'health'
                    : null
            : null;
      if (phase !== null) {
        try {
          const grant = await verifyAutomationWorkGrant(
            c.env,
            bearer,
            phase,
            c.req.header(UTS_AUTOMATION_REQUEST_HEADER),
            executionCtx
          );
          if (grant) {
            c.set('userId', grant.binding.subject);
            c.set('botWorkGrant', grant);
            return next();
          }
        } catch (error) {
          const denied = error instanceof TRPCError && error.code === 'FORBIDDEN';
          return buildTrpcErrorResponse(
            denied ? 403 : 503,
            denied ? 'Work grant denied' : 'Work grant authorization unavailable',
            procedureName ?? undefined
          );
        }
      }
    }
    const botOperation =
      pathname === '/trpc/sendMessageV2'
        ? 'session.continue'
        : pathname === '/trpc/prepareSession' || pathname === '/trpc/initiateFromKilocodeSessionV2'
          ? 'session.launch'
          : null;
    const botBearer =
      botOperation &&
      c.env.UTS_BOT_WORK_GRANT_ACCEPT === 'true' &&
      c.req.method === 'POST' &&
      url.search === ''
        ? extractBearerToken(authHeader ?? null)
        : null;
    const isBotRouteUtsBearer = botBearer !== null && userBearerFamily(botBearer) === 'uts';
    const botRoute =
      isBotRouteUtsBearer &&
      botBearer.length <= MAX_AUTHORIZATION_LENGTH &&
      c.env.UTS_KILO_API_WRITE_ACCEPT === 'true' &&
      procedureName !== null &&
      // A Kilo API prepare carries no session id but must not be read as a bot work grant.
      (procedureName === 'prepareSession' || kiloApiWriteSessionKey(procedureName) !== undefined)
        ? readRoutingClaims(botBearer)
        : undefined;
    // On shared routes the audience chooses a verifier; a refusal never retries the other one.
    if (botOperation && isBotRouteUtsBearer && botRoute?.audienceHint !== 'kilo-api') {
      let grant: BotWorkGrant;
      try {
        grant = await verifyBotWorkGrant(c.env, botBearer, botOperation, executionCtx);
      } catch (error) {
        const denied = error instanceof TRPCError && error.code === 'FORBIDDEN';
        return buildTrpcErrorResponse(
          denied ? 403 : 503,
          denied ? 'Bot work grant denied' : 'Bot authorization unavailable',
          procedureName ?? undefined
        );
      }
      c.set('userId', grant.binding.subject);
      c.set('botWorkGrant', grant);
      return next();
    }
    const cloudAgentAuthorityAllowed =
      (c.env.UTS_WORKSPACE_SIDEBAR_ACCEPT === 'true' &&
        c.req.method === 'POST' &&
        pathname === '/trpc/authorizeWorkspaceSidebar' &&
        url.search === '') ||
      procedureName === 'prepareSession' ||
      (procedureName !== null && isCloudAgentManagementPath(procedureName));
    let result: Awaited<ReturnType<typeof validateKiloToken>>;
    try {
      const hosted = await hostedCliAuth(c, url);
      if (hosted instanceof Response)
        return sessionReaderRefusal(hosted, procedureName ?? undefined);
      if (hosted) {
        c.set('userId', hosted.userId);
        c.set('authToken', hosted.token);
        c.set('hostedTenant', hosted.tenant);
        return next();
      }
      const mode = c.env.USER_BEARER_ACCEPT;
      const acceptance = userBearerAcceptance(mode);
      const utsEnabled = acceptance !== null && acceptance.uts;
      if (utsEnabled && authHeader !== undefined && authHeader.length > MAX_AUTHORIZATION_LENGTH) {
        return buildTrpcErrorResponse(401, 'Invalid or expired token', procedureName ?? undefined);
      }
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
      if (
        c.env.UTS_PERSONAL_RUNTIME_CONTROL_ACCEPT === 'true' &&
        family === 'uts' &&
        token !== null &&
        readRoutingClaims(token)?.audienceHint === 'cloud-agent-next'
      ) {
        const admission = await admitPersonalRuntimeControl(c, token, url, executionCtx);
        if (admission instanceof Response) return admission;
        if (admission !== null) {
          c.set('userId', admission.userId);
          c.set('personalRuntimeControl', admission);
          return next();
        }
      }
      const worktreeChatCreate =
        c.env.UTS_WORKTREE_CHAT_ACCEPT === 'true' &&
        family === 'uts' &&
        token !== null &&
        c.req.method === 'POST' &&
        pathname === '/trpc/createWorktreeChat' &&
        url.search === '';
      if (worktreeChatCreate) {
        const decision = await worktreeChatCreateGate.decide(
          token,
          sessionReaderEnv(c.env),
          requestOrg === undefined ? 'personal' : 'organization',
          promise => executionCtx?.waitUntil(promise),
          requestOrg ?? undefined
        );
        if (decision.kind === 'refused') {
          logger.withFields({ reason: decision.reason }).warn('Worktree chat admission refused');
          return sessionReaderRefusal(decision.response, procedureName ?? undefined);
        }
        if (decision.kind !== 'uts') {
          return buildTrpcErrorResponse(
            401,
            'Invalid or expired token',
            procedureName ?? undefined
          );
        }
        // The shared verifier tolerates a 60 s clock skew, so refuse an already-expired token
        // here: a worktree create must not run on a credential past its own `exp`.
        if (decision.claims.exp <= Math.floor(Date.now() / 1000)) {
          return buildTrpcErrorResponse(
            401,
            'Invalid or expired token',
            procedureName ?? undefined
          );
        }
        const { userId, org } = decision.caller;
        const account = await findKiloUserPepper(c.env.HYPERDRIVE.connectionString, userId);
        // A null pepper cannot seal the destination authority; refuse it before the handler so no
        // session or ownership row is written first.
        if (!account || account.blocked || account.pepper === null) {
          return buildTrpcErrorResponse(
            401,
            'Invalid or expired token',
            procedureName ?? undefined
          );
        }
        // The verified account, its pepper and the proved organization travel only as this
        // in-process admission. No bearer exists for another procedure to accept, and the handler
        // seals the destination runtime authority from the admission directly.
        c.set('userId', userId);
        c.set(
          'worktreeChatAdmission',
          createWorktreeChatAdmission({
            userId,
            pepper: account.pepper,
            organizationId: org ?? null,
          })
        );
        return next();
      }
      const readRoute = readRouteOf(pathname, c.env, requestOrg ?? undefined);
      const pendingInteractionsReadRoute =
        pathname === '/trpc/getPendingInteractions' &&
        c.env.UTS_PENDING_INTERACTIONS_READ_ACCEPT === 'true';
      if (
        c.env.UTS_ORG_PENDING_INTERACTIONS_READ_ACCEPT === 'true' &&
        pathname === '/trpc/getPendingInteractions' &&
        family === 'uts' &&
        token !== null
      ) {
        const routing = readRoutingClaims(token);
        if (routing?.audienceHint === 'kilo-api') {
          if (c.req.method !== 'GET' || url.searchParams.has('batch')) {
            return buildTrpcErrorResponse(400, 'Expected one query', 'getPendingInteractions');
          }
          const route =
            routing.claims?.scope === KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE
              ? 'mobile'
              : routing.claims?.scope === KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE
                ? 'mcp'
                : null;
          if (route === null || requestOrg === undefined || requestOrg === null) {
            return buildTrpcErrorResponse(403, 'Session access denied', 'getPendingInteractions');
          }
          const decision = await orgPendingInteractionsGate.decide(
            token,
            sessionReaderEnv(c.env),
            route,
            promise => executionCtx?.waitUntil(promise),
            requestOrg
          );
          if (decision.kind !== 'uts') {
            return decision.kind === 'refused'
              ? sessionReaderRefusal(decision.response, 'getPendingInteractions')
              : buildTrpcErrorResponse(401, 'Invalid or expired token', 'getPendingInteractions');
          }
          const serviceAuthorization = c.req.header(INTERNAL_SERVICE_AUTHORIZATION_HEADER);
          if (!serviceAuthorization || c.req.raw.headers.has(INTERNAL_API_KEY_HEADER)) {
            return buildTrpcErrorResponse(
              401,
              'Web service proof required',
              'getPendingInteractions'
            );
          }
          const service = await verifyServiceToken(
            c.env,
            serviceAuthorization,
            ORG_PENDING_INTERACTIONS_FORWARD,
            executionCtx
          );
          if (!service.ok) {
            return sessionReaderRefusal(service.response, 'getPendingInteractions');
          }
          const { userId } = decision.caller;
          const account = await findKiloUserPepper(c.env.HYPERDRIVE.connectionString, userId);
          if (!account || account.blocked) {
            return buildTrpcErrorResponse(
              401,
              'Invalid or expired token',
              'getPendingInteractions'
            );
          }
          c.set('userId', userId);
          c.set('utsSessionReaderUserId', userId);
          c.set('utsOrgPendingInteractionsOrganizationId', requestOrg);
          return next();
        }
      }
      const previewOptionsReadRoute =
        pathname === '/trpc/getPreviewOptions' && c.env.UTS_PREVIEW_OPTIONS_READ_ACCEPT === 'true';
      const messageResultReadRoute =
        pathname === '/trpc/getMessageResult' &&
        c.env.UTS_ORG_MESSAGE_RESULT_READ_ACCEPT === 'true';
      const personalMessageResultReadRoute =
        pathname === '/trpc/getMessageResult' && c.env.UTS_MESSAGE_RESULT_READ_ACCEPT === 'true';
      // With both switches on, an organization-bearing token takes the organization route and
      // any other token the personal one; neither route falls back to the other's scope.
      const messageResultTokenOrg =
        family === 'uts' &&
        token !== null &&
        messageResultReadRoute &&
        personalMessageResultReadRoute
          ? readRoutingClaims(token)?.claims?.org
          : undefined;
      const messageResultRead =
        messageResultReadRoute &&
        (!personalMessageResultReadRoute || messageResultTokenOrg !== undefined);
      const personalMessageResultRead = personalMessageResultReadRoute && !messageResultRead;
      const personalHistoryHydrate =
        pathname === '/trpc/getSessionMessagesPage' &&
        c.env.UTS_SESSION_HISTORY_HYDRATE_ACCEPT === 'true';
      // Each personal route decides under its own scope only.
      const personalRoute = personalMessageResultRead
        ? 'getMessageResult'
        : personalHistoryHydrate
          ? 'getSessionMessagesPage'
          : null;
      const environmentBuildRead =
        c.env.UTS_ENVIRONMENT_BUILD_READ_ACCEPT === 'true'
          ? PERSONAL_ENVIRONMENT_BUILD_READ_PATHS[pathname]
          : undefined;
      const offersRead =
        pathname === '/trpc/getSandboxSelectionOptions' &&
        c.env.UTS_ALLOCATION_OFFERS_READ_ACCEPT === 'true';
      // A forwarded `kilo-api` grant names its organization, or is personal and follows the
      // request's organization through the handler's membership and ownership checks.
      const kiloApiReadOperation =
        c.req.method === 'GET' && readRoute !== null ? 'sessions.read' : null;
      // The personal hydrator is a query (GET /trpc/getSessionMessagesPage). It is admitted only
      // under its own signed kilo-api scope and only while the Worker switch is on; the passive
      // read scope never selects it.
      const kiloApiHistoryHydrateOperation =
        c.req.method === 'GET' &&
        pathname === '/trpc/getSessionMessagesPage' &&
        c.env.UTS_SESSION_HISTORY_HYDRATE_ACCEPT === 'true'
          ? 'sessions.history.hydrate'
          : null;
      const utsWriteEnabled = c.env.UTS_KILO_API_WRITE_ACCEPT === 'true';
      const kiloApiWriteOperation =
        utsWriteEnabled &&
        c.req.method === 'POST' &&
        procedureName !== null &&
        pathname === `/trpc/${procedureName}` &&
        kiloApiWriteSessionKey(procedureName) !== undefined
          ? 'sessions.write'
          : null;
      // Preparation creates the session, so it has no input session id to check: the write grant
      // is verified on the one procedure name and the created session records the credential.
      const kiloApiPrepareOperation =
        utsWriteEnabled &&
        c.req.method === 'POST' &&
        procedureName === 'prepareSession' &&
        pathname === '/trpc/prepareSession'
          ? 'sessions.prepare'
          : null;
      const unbatchedPost = c.req.method === 'POST' && url.search === '';
      const personalDelete = !unbatchedPost
        ? null
        : pathname === '/trpc/deleteSession' && personalDeleteRouteEnabled(c.env, 'deleteSession')
          ? 'deleteSession'
          : pathname === '/trpc/deleteHostedWorkspaceSession' &&
              personalDeleteRouteEnabled(c.env, 'deleteHostedWorkspaceSession')
            ? 'deleteHostedWorkspaceSession'
            : null;
      const scopedDelete =
        unbatchedPost && pathname === '/trpc/deleteWorktree' && acceptsSoleWorktreeDelete(c.env);
      const routing =
        family === 'uts' &&
        token !== null &&
        (kiloApiWriteOperation ||
          kiloApiReadOperation ||
          kiloApiPrepareOperation ||
          kiloApiHistoryHydrateOperation)
          ? (botRoute ?? readRoutingClaims(token))
          : undefined;
      const claims = routing?.claims;
      const audience = claims === undefined ? undefined : routing?.audienceHint;
      const signedOrg = claims?.org;
      const kiloApiOperation =
        audience === 'kilo-api'
          ? (kiloApiPrepareOperation ??
            kiloApiWriteOperation ??
            kiloApiReadOperation ??
            kiloApiHistoryHydrateOperation)
          : null;
      // sendMessage may look up the model through getSession before submitting a new turn.
      const kiloApiBaseRoute:
        | 'sessions.read'
        | 'sessions.write'
        | 'sessions.prepare'
        | 'sessions.history.hydrate'
        | null =
        kiloApiOperation === 'sessions.read' &&
        utsWriteEnabled &&
        pathname === '/trpc/getSession' &&
        claims?.scope === 'kilo-api:cloud-agent.sessions.write'
          ? 'sessions.write'
          : kiloApiOperation === 'sessions.read' ||
              kiloApiOperation === 'sessions.write' ||
              kiloApiOperation === 'sessions.prepare'
            ? kiloApiOperation
            : null;
      if (audience === 'kilo-api' && kiloApiBaseRoute !== null && signedOrg !== undefined) {
        if (requestOrg !== undefined && requestOrg !== signedOrg) {
          return buildTrpcErrorResponse(
            403,
            'Organization does not match the credential',
            procedureName ?? undefined
          );
        }
      }
      // Hydration is its own personal-only authority: it never joins the read/write selector and
      // never derives an organization-bound route. Any organization on the credential or request
      // is refused outright.
      const kiloApiHistoryHydrateRoute = kiloApiOperation === 'sessions.history.hydrate';
      if (kiloApiHistoryHydrateRoute && (signedOrg !== undefined || requestOrg !== undefined)) {
        return buildTrpcErrorResponse(403, 'Session access denied', procedureName ?? undefined);
      }
      const kiloApiRoute = kiloApiHistoryHydrateRoute
        ? 'sessions.history.hydrate'
        : kiloApiBaseRoute === null
          ? null
          : operationRouteName(kiloApiBaseRoute, signedOrg !== undefined);
      const kiloApiRequestOrg = kiloApiRoute?.endsWith('.org') ? signedOrg : undefined;
      if (
        (acceptance === null || acceptance.uts) &&
        (kiloApiRoute !== null ||
          personalDelete !== null ||
          scopedDelete ||
          (c.req.method === 'GET' &&
            (readRoute !== null ||
              pendingInteractionsReadRoute ||
              previewOptionsReadRoute ||
              offersRead ||
              messageResultRead ||
              personalRoute !== null ||
              environmentBuildRead !== undefined)))
      ) {
        const env = sessionReaderEnv(c.env);
        const waitUntil = (promise: Promise<unknown>) => executionCtx?.waitUntil(promise);
        const decision =
          personalDelete !== null
            ? await personalDeleteGate.decide(token, env, personalDelete, waitUntil)
            : kiloApiRoute !== null
              ? await kiloApiOperationGate.decide(
                  token,
                  env,
                  kiloApiRoute,
                  waitUntil,
                  kiloApiRequestOrg
                )
              : scopedDelete
                ? await soleWorktreeDeleteReaderGate.decide(token, env, 'deleteWorktree', waitUntil)
                : messageResultRead
                  ? await orgMessageResultReaderGate.decide(
                      token,
                      env,
                      'getMessageResult',
                      waitUntil
                    )
                  : personalRoute !== null
                    ? await personalMessageResultReaderGate.decide(
                        token,
                        env,
                        personalRoute,
                        waitUntil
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
                        : previewOptionsReadRoute
                          ? await previewOptionsReaderGate.decide(
                              token,
                              env,
                              'getPreviewOptions',
                              waitUntil
                            )
                          : environmentBuildRead !== undefined
                            ? await environmentBuildReaderGate.decide(
                                token,
                                env,
                                environmentBuildRead,
                                waitUntil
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
          } else if (scopedDelete) {
            c.set('utsSoleWorktreeDeleteUserId', userId);
          } else if (personalDelete === 'deleteSession') {
            c.set('utsSessionDeleteUserId', userId);
          } else if (personalDelete === 'deleteHostedWorkspaceSession') {
            c.set('utsHostedWorkspaceDeleteUserId', userId);
          } else if (environmentBuildRead !== undefined) {
            c.set('utsEnvironmentBuildReadUserId', userId);
          } else if (personalRoute !== null) {
            // A personal read names no organization; a request that names one is refused.
            if (org !== null || requestOrg !== undefined) {
              return buildTrpcErrorResponse(
                403,
                'Session access denied',
                procedureName ?? undefined
              );
            }
            c.set('userId', userId);
            c.set('utsSessionReaderUserId', userId);
          } else {
            // The handlers act for this user. The UTS token is never ctx.authToken: it is not a
            // Kilo credential, and code that verifies one must not receive it.
            c.set('userId', userId);
            c.set('utsSessionReaderUserId', userId);
            const authorizedOrganization =
              kiloApiBaseRoute === 'sessions.prepare'
                ? (org ?? undefined)
                : (org ?? requestOrg ?? undefined);
            if (authorizedOrganization !== undefined) {
              c.set('utsSessionReaderOrganizationId', authorizedOrganization);
            }
            if (kiloApiBaseRoute === 'sessions.prepare' && token !== null) {
              c.set('utsPrepareBearer', token);
            }
            if (kiloApiWriteOperation !== null && kiloApiRoute !== null && token !== null) {
              c.set('utsWriteBearer', token);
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
    if (result.organizationId !== undefined) {
      c.set('legacyTokenOrganizationId', result.organizationId);
    }
    if (result.cloudAgentAuthority) c.set('cloudAgentAuthority', result.cloudAgentAuthority);
    if (result.botId) {
      c.set('botId', result.botId);
    }

    await next();
  }
);
