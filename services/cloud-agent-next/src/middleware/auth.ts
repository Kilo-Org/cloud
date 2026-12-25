import { createMiddleware } from 'hono/factory';
import type { Context, Next } from 'hono';
import { decodeJwt } from 'jose';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { extractBearerToken } from '@kilocode/worker-utils';
import { admitsInteractiveOrganizationCredential } from '@kilocode/worker-utils/organization-sso';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import { observeUserAuth } from '@kilocode/worker-utils/user-auth-observation';
import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  ORGANIZATION_ID_HEADER,
  UTS_AUTOMATION_REQUEST_HEADER,
  isInteractiveUserUtsGrant,
  orgPendingInteractionsGrant,
} from '@kilocode/uts-contracts';
import { MAX_AUTHORIZATION_LENGTH } from '@kilocode/verify';
import {
  createUtsUserGate,
  userBearerFamily,
  type UtsAccessTokenClaims,
  type UtsUserRoute,
} from '@kilocode/worker-uts-auth';
import type { HonoContext } from '../hono-context.js';
import { cloudAgentFeedEnv } from '../uts/feed-auth.js';
import { readCloudAgentNextSecret, secretReadFailure } from '../secrets.js';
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
  PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURE_NAMES,
  PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE,
  type PersonalEnvironmentBuildRead,
} from '../shared/personal-environment-build-read.js';
import { kiloApiWriteSessionKey } from '../uts-write-procedures.js';
import { WORKTREE_CHAT_SCOPE } from '@kilocode/worker-utils/worktree-runtime-grant';
import { createWorktreeChatAdmission } from '../worktree-chat-admission.js';
import {
  admitPersonalRuntimeControl,
  personalRuntimeControlRoutes,
} from '../personal-runtime-control.js';
import { hostedCliAuth } from './hosted-cli-auth.js';
import {
  interactiveOrganizationSsoDb,
  interactiveOrganizationSsoProof,
  withInteractiveSessionSso,
  type InteractiveSessionSso,
} from '../interactive-session-sso.js';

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

/**
 * The Web receivers forward the caller's `kilo-api` grant, not a Worker token. These are the only
 * `kilo-api` scopes the Worker admits, and only on the Cloud Agent procedures they name; every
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
  // Organization-bound history hydration stays separate from passive reads and personal
  // hydration; the route takes the token's organization and the request organization together.
  'sessions.history.hydrate.org': operationRoute(
    'kilo-api:cloud-agent.org-session-history.hydrate',
    'required'
  ),
} as const satisfies Record<string, UtsUserRoute>;

const orgPendingInteractionsRoutes = {
  mobile: {
    ...operationRoute(KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE, 'required'),
    authorizeCaller: claims => orgPendingInteractionsGrant(claims) !== null,
  },
  mcp: {
    ...operationRoute(KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE, 'required'),
    authorizeCaller: claims => orgPendingInteractionsGrant(claims) !== null,
  },
} as const satisfies Record<string, UtsUserRoute>;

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

/** Effectful organization history hydration: the credential, request and session agree on org. */
const organizationSessionHistoryHydrate = {
  scope: 'cloud-agent-next:org-session-history.hydrate',
  requiresSession: true,
  org: 'required',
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

/**
 * Mobile holds a `kilo-api` Cloud Agent write grant, so the two personal delete procedures accept
 * it beside the browser grant. Each handler still requires the caller to own the target, and the
 * `org: 'forbidden'` routes keep organization-bound deletes on the `cloud-agent-next` gate.
 */
const kiloApiPersonalDeleteRoutes = {
  deleteSession: operationRoute('kilo-api:cloud-agent.sessions.write', 'forbidden'),
  deleteHostedWorkspaceSession: operationRoute('kilo-api:cloud-agent.sessions.write', 'forbidden'),
} as const satisfies Record<string, UtsUserRoute>;

const personalEnvironmentBuildRead = {
  scope: PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE,
  requiresSession: true,
  org: 'forbidden',
} as const;
const environmentBuildReaderRoutes = Object.fromEntries(
  PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURE_NAMES.map(
    procedure => [procedure, personalEnvironmentBuildRead] as const
  )
) as Readonly<Record<PersonalEnvironmentBuildRead, typeof personalEnvironmentBuildRead>>;

/**
 * The read route a verified UTS identity may take today, and the organization the request names.
 * A named organization selects the organization-bound route, so the token's `org` must equal it.
 * Each later operation adds its own procedures here as its handler learns the verified identity.
 */
function readRouteOf(
  pathname: string,
  requestOrg: string | undefined
): { route: 'sessions.read' | 'sessions.read.org'; requestOrg?: string } | null {
  const isRead =
    pathname === '/trpc/getSession' ||
    pathname === '/trpc/getPreparationAttempts' ||
    pathname === '/trpc/getSandboxStatus' ||
    pathname === '/trpc/getWorktreeChanges' ||
    pathname === '/trpc/getWorktreeFile' ||
    pathname === '/trpc/listPreviewServices' ||
    pathname === '/trpc/getWorkspaceSnapshotRecovery';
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

/**
 * A worktree chat create is a browser launch: the Web BFF mints this one exact scope for the
 * current browser session, personal or bound to the source session's organization. The Worker
 * admits it and seals the destination runtime authority from the verified caller, so the browser
 * admission never becomes a Kilo credential.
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

/**
 * One gate per audience, built at module scope so its verifier and trust caches serve every
 * request of the isolate. Each route key names one exact capability and tenant shape; a duplicate
 * procedure that accepts two different scopes carries two keys (for example `getMessageResult`
 * for the personal read and `getMessageResult.org` for the organization-bound one).
 */
const cloudAgentGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: {
    ...cloudAgentOperationRoutes,
    ...personalDeleteRoutes,
    ...environmentBuildReaderRoutes,
    getPendingInteractions: pendingInteractionsRead,
    getPreviewOptions: previewOptionsRead,
    getMessageResult: personalMessageResultRead,
    'getMessageResult.org': orgMessageResultRead,
    getSandboxSelectionOptions: allocationOffersRead,
    getSessionMessagesPage: personalSessionHistoryHydrate,
    'getSessionMessagesPage.org': organizationSessionHistoryHydrate,
    deleteWorktree: soleWorktreeDelete,
    'worktreeChatCreate.personal': worktreeChatCreateRoutes.personal,
    'worktreeChatCreate.organization': worktreeChatCreateRoutes.organization,
  },
});

const kiloApiGate = createUtsUserGate({
  audience: 'kilo-api',
  routes: {
    ...kiloApiOperationRoutes,
    ...orgPendingInteractionsRoutes,
    ...kiloApiPersonalDeleteRoutes,
  },
});

/** The scopes this deployment dispatches, so the metadata advertises only what a token can use. */
const readerMetadataGate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: {
    'sessions.read': cloudAgentOperationRoutes['sessions.read'],
    'sessions.read.org': cloudAgentOperationRoutes['sessions.read.org'],
    getPendingInteractions: pendingInteractionsRead,
    getPreviewOptions: previewOptionsRead,
    getMessageResult: orgMessageResultRead,
    ...environmentBuildReaderRoutes,
    getSandboxSelectionOptions: allocationOffersRead,
    personalMessageResult: personalMessageResultRead,
    getSessionMessagesPage: personalSessionHistoryHydrate,
    'getSessionMessagesPage.org': organizationSessionHistoryHydrate,
    worktreeChatCreatePersonal: worktreeChatCreateRoutes.personal,
    worktreeChatCreateOrganization: worktreeChatCreateRoutes.organization,
    ...personalRuntimeControlRoutes,
    ...personalDeleteRoutes,
    deleteWorktree: soleWorktreeDelete,
  },
});

export function sessionReaderResourceMetadata(c: Context<HonoContext>) {
  const response = readerMetadataGate.metadata(cloudAgentFeedEnv(c.env));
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

/** A fixed SSO refusal that no cache may keep: the answer depends on the live policy. */
function ssoRefusal(status: number, message: string, procedure: string | undefined): Response {
  const response = buildTrpcErrorResponse(status, message, procedure);
  response.headers.set('cache-control', 'no-store');
  return response;
}

/**
 * Starts an independent lookup now and returns its handle, while turning a synchronous throw into
 * a rejection. The pending rejection is marked handled so an early refusal that stops awaiting the
 * second lookup never surfaces an unhandled rejection.
 */
function beginLookup<T>(start: () => T | Promise<T>): () => Promise<T> {
  const pending = (async () => start())();
  void pending.catch(() => undefined);
  return () => pending;
}

/**
 * The live organization SSO decision for an interactive user credential: 403 when the policy
 * refuses it, 503 when the policy cannot be read. Returns null when the credential is not an
 * interactive user token acting for an organization, or the policy admits it. A workload or
 * delegated grant carries its own admission and is never sent here.
 *
 * `tokenOrganizationId` is the payer the credential binds, when it binds one, and
 * `ssoOrganizationId` the WorkOS organization it signed through, when its token names one: a
 * session signed for another payer never stands as this organization's proof.
 */
async function organizationSsoRefusal(
  c: Context<HonoContext>,
  organizationId: string | null,
  claims: UtsAccessTokenClaims,
  procedure: string | undefined
): Promise<Response | null> {
  if (organizationId === null || !isInteractiveUserUtsGrant(claims)) return null;
  let admitted: boolean;
  try {
    admitted = await admitsInteractiveOrganizationCredential(
      interactiveOrganizationSsoDb(c.env.HYPERDRIVE.connectionString),
      {
        organizationId,
        ...interactiveOrganizationSsoProof(claims),
      }
    );
  } catch {
    return ssoRefusal(503, 'Authentication is temporarily unavailable', procedure);
  }
  return admitted ? null : ssoRefusal(403, 'Session access denied', procedure);
}

/**
 * The request's interactive SSO facts, for the session check a handler runs after the gate over a
 * session whose organization the request itself did not name. A workload or delegated grant
 * carries no interactive marker and passes none; the admitted organization is the one whose
 * policy this request already answered, so the session check reads no second policy for it.
 */
function interactiveSessionSso(
  claims: UtsAccessTokenClaims,
  admittedOrganizationId: string | null
): InteractiveSessionSso | undefined {
  if (!isInteractiveUserUtsGrant(claims)) return undefined;
  return {
    ...interactiveOrganizationSsoProof(claims),
    ...(admittedOrganizationId !== null && { admittedOrganizationId }),
  };
}

/**
 * Token sources minted by a service or automation workflow rather than an interactive user
 * client. A legacy credential that names one of these carries its own admission and does not
 * follow the organization's live SSO policy.
 */
const nonInteractiveLegacyTokenSources: ReadonlySet<string> = new Set([
  'cloud-agent',
  'webhook-trigger',
  'code-review',
  'security-agent',
  'kilo-bot',
  'mcp-catalog',
  'internal-bot',
  'discord-bot',
]);

/**
 * Whether a verified legacy Kilo credential represents an interactive user rather than a
 * service, automation or delegated workload. Only those credentials follow the organization's
 * live SSO policy; every other credential carries its own admission.
 */
function isInteractiveLegacyCredential(
  result: Extract<Awaited<ReturnType<typeof validateKiloToken>>, { success: true }>
): boolean {
  if (result.botId !== undefined || result.cloudAgentAuthority !== undefined) return false;
  if (result.internalApiUse === true) return false;
  if (result.tokenPurpose !== undefined) {
    return result.tokenPurpose === 'human-api' || result.tokenPurpose === 'device-access';
  }
  if (result.runtimeAdmissionSource === 'automation') return false;
  if (result.runtimeAdmissionSource === 'user') return true;
  if (result.tokenSource !== undefined) {
    return !nonInteractiveLegacyTokenSources.has(result.tokenSource);
  }
  return true;
}

export const authMiddleware = createMiddleware<HonoContext>(
  async (c: Context<HonoContext>, next: Next) => {
    const authHeader = c.req.header('authorization');
    const executionCtx = requestContext(c);
    const url = new URL(c.req.url);
    const { pathname } = url;
    const procedureName = extractProcedureName(pathname);
    const bearer = extractBearerToken(authHeader ?? null);
    if (bearer && userBearerFamily(bearer) === 'uts') {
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
      botOperation && c.req.method === 'POST' && url.search === ''
        ? extractBearerToken(authHeader ?? null)
        : null;
    const isBotRouteUtsBearer = botBearer !== null && userBearerFamily(botBearer) === 'uts';
    const botRoute =
      isBotRouteUtsBearer &&
      botBearer.length <= MAX_AUTHORIZATION_LENGTH &&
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
      (c.req.method === 'POST' &&
        (pathname === '/trpc/authorizeWorkspaceSidebar' ||
          pathname === '/trpc/workspaceSidebarStatus') &&
        url.search === '') ||
      procedureName === 'prepareSession' ||
      (procedureName !== null && isCloudAgentManagementPath(procedureName));
    let result: Awaited<ReturnType<typeof validateKiloToken>>;
    let legacyRoute = 'generic';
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
      if (authHeader !== undefined && authHeader.length > MAX_AUTHORIZATION_LENGTH) {
        return buildTrpcErrorResponse(401, 'Invalid or expired token', procedureName ?? undefined);
      }
      const token = extractBearerToken(authHeader ?? null);
      const family = token !== null ? userBearerFamily(token) : null;
      // Only these exact, single GET paths may carry a scoped user identity into tRPC.
      const rawRequestOrg = c.req.header(ORGANIZATION_ID_HEADER);
      const requestOrg =
        rawRequestOrg === undefined ? undefined : canonicalOrganizationId(rawRequestOrg);
      if (rawRequestOrg !== undefined && requestOrg === null && family === 'uts') {
        return buildTrpcErrorResponse(400, 'Invalid organization id', procedureName ?? undefined);
      }
      if (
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
        family === 'uts' &&
        token !== null &&
        c.req.method === 'POST' &&
        pathname === '/trpc/createWorktreeChat' &&
        url.search === '';
      if (worktreeChatCreate) {
        const worktreeChatRoute =
          requestOrg === undefined
            ? 'worktreeChatCreate.personal'
            : 'worktreeChatCreate.organization';
        const decision = await cloudAgentGate.decide(
          token,
          cloudAgentFeedEnv(c.env),
          worktreeChatRoute,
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
        // Both lookups start together, but the account answer is awaited first so a refused
        // account returns without waiting for a slow SSO policy read.
        const accountLookup = beginLookup(() =>
          findKiloUserPepper(c.env.HYPERDRIVE.connectionString, userId)
        );
        const ssoLookup =
          org !== null && isInteractiveUserUtsGrant(decision.claims)
            ? beginLookup(() =>
                organizationSsoRefusal(c, org, decision.claims, procedureName ?? undefined)
              )
            : null;
        const account = await accountLookup();
        // A null pepper cannot seal the destination authority; refuse it before the handler so no
        // session or ownership row is written first.
        if (!account || account.blocked || account.pepper === null) {
          return buildTrpcErrorResponse(
            401,
            'Invalid or expired token',
            procedureName ?? undefined
          );
        }
        // A browser launch on an organization's session answers to that organization's live
        // SSO policy before any admission is sealed. A personal launch names no organization.
        const ssoRefused = ssoLookup === null ? null : await ssoLookup();
        if (ssoRefused !== null) return ssoRefused;
        const interactiveSso = interactiveSessionSso(decision.claims, org);
        // The verified account, its pepper and the proved organization travel only as this
        // in-process admission. No bearer exists for another procedure to accept, and the handler
        // seals the destination runtime authority from the admission directly.
        observeUserAuth('cloud-agent-next', worktreeChatRoute, 'uts');
        c.set('userId', userId);
        c.set(
          'worktreeChatAdmission',
          createWorktreeChatAdmission({
            userId,
            pepper: account.pepper,
            organizationId: org ?? null,
          })
        );
        return withInteractiveSessionSso(interactiveSso, next);
      }
      const readRoute = readRouteOf(pathname, requestOrg ?? undefined);
      const pendingInteractionsReadRoute = pathname === '/trpc/getPendingInteractions';
      if (pathname === '/trpc/getPendingInteractions' && family === 'uts' && token !== null) {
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
          const decision = await kiloApiGate.decide(
            token,
            cloudAgentFeedEnv(c.env),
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
          // Two credentials stay their own refusal; an absent proof goes to the verifier so it
          // carries the same RFC 9728 discovery challenge as an invalid one.
          if (c.req.raw.headers.has(INTERNAL_API_KEY_HEADER)) {
            return buildTrpcErrorResponse(
              401,
              'Web service proof required',
              'getPendingInteractions'
            );
          }
          // A refused service proof must stay cheap: no account or SSO lookup runs until the
          // service token is admitted.
          const service = await verifyServiceToken(
            c.env,
            serviceAuthorization ?? null,
            ORG_PENDING_INTERACTIONS_FORWARD,
            executionCtx
          );
          if (!service.ok) {
            return sessionReaderRefusal(service.response, 'getPendingInteractions');
          }
          const { userId } = decision.caller;
          // Both lookups start together, but the account answer is awaited first so a refused
          // account returns without waiting for a slow SSO policy read.
          const accountLookup = beginLookup(() =>
            findKiloUserPepper(c.env.HYPERDRIVE.connectionString, userId)
          );
          const ssoLookup = isInteractiveUserUtsGrant(decision.claims)
            ? beginLookup(() =>
                organizationSsoRefusal(c, requestOrg, decision.claims, 'getPendingInteractions')
              )
            : null;
          const account = await accountLookup();
          if (!account || account.blocked) {
            return buildTrpcErrorResponse(
              401,
              'Invalid or expired token',
              'getPendingInteractions'
            );
          }
          // An interactive mobile grant answers to the organization's live SSO policy; the
          // exchanged MCP delegation keeps its grant-based admission.
          const ssoRefused = ssoLookup === null ? null : await ssoLookup();
          if (ssoRefused !== null) return ssoRefused;
          observeUserAuth('cloud-agent-next', 'pending_interactions', 'uts');
          c.set('userId', userId);
          c.set('utsSessionReaderUserId', userId);
          c.set('utsOrgPendingInteractionsOrganizationId', requestOrg);
          return withInteractiveSessionSso(
            interactiveSessionSso(decision.claims, requestOrg),
            next
          );
        }
      }
      const previewOptionsReadRoute = pathname === '/trpc/getPreviewOptions';
      // An organization-bearing token takes the organization route and any other token the
      // personal one; neither route falls back to the other's scope.
      const messageResultPath = pathname === '/trpc/getMessageResult';
      const messageResultTokenOrg =
        family === 'uts' && token !== null && messageResultPath
          ? readRoutingClaims(token)?.claims?.org
          : undefined;
      const messageResultRead = messageResultPath && messageResultTokenOrg !== undefined;
      const personalMessageResultRead = messageResultPath && messageResultTokenOrg === undefined;
      const historyHydratePath = pathname === '/trpc/getSessionMessagesPage';
      const historyHydrateTokenOrg =
        family === 'uts' && token !== null && historyHydratePath
          ? readRoutingClaims(token)?.claims?.org
          : undefined;
      const organizationHistoryHydrateRead =
        historyHydratePath && historyHydrateTokenOrg !== undefined;
      const personalHistoryHydrate = historyHydratePath && historyHydrateTokenOrg === undefined;
      // Each personal route decides under its own scope only.
      const personalRoute = personalMessageResultRead
        ? 'getMessageResult'
        : personalHistoryHydrate
          ? 'getSessionMessagesPage'
          : null;
      const environmentBuildRead = PERSONAL_ENVIRONMENT_BUILD_READ_PATHS[pathname];
      const offersRead = pathname === '/trpc/getSandboxSelectionOptions';
      // A forwarded `kilo-api` grant names its organization, or is personal and follows the
      // request's organization through the handler's membership and ownership checks.
      const kiloApiReadOperation =
        c.req.method === 'GET' && readRoute !== null ? 'sessions.read' : null;
      // The personal hydrator is a query (GET /trpc/getSessionMessagesPage). It is admitted only
      // under its own signed kilo-api scope and only while the Worker switch is on; the passive
      // read scope never selects it.
      const kiloApiHistoryHydrateOperation =
        c.req.method === 'GET' && pathname === '/trpc/getSessionMessagesPage'
          ? 'sessions.history.hydrate'
          : null;
      const kiloApiWriteOperation =
        c.req.method === 'POST' &&
        procedureName !== null &&
        pathname === `/trpc/${procedureName}` &&
        kiloApiWriteSessionKey(procedureName) !== undefined
          ? 'sessions.write'
          : null;
      // Preparation creates the session, so it has no input session id to check: the write grant
      // is verified on the one procedure name and the created session records the credential.
      const kiloApiPrepareOperation =
        c.req.method === 'POST' &&
        procedureName === 'prepareSession' &&
        pathname === '/trpc/prepareSession'
          ? 'sessions.prepare'
          : null;
      const unbatchedPost = c.req.method === 'POST' && url.search === '';
      const personalDelete = !unbatchedPost
        ? null
        : pathname === '/trpc/deleteSession'
          ? 'deleteSession'
          : pathname === '/trpc/deleteHostedWorkspaceSession'
            ? 'deleteHostedWorkspaceSession'
            : null;
      const scopedDelete = unbatchedPost && pathname === '/trpc/deleteWorktree';
      const routing =
        family === 'uts' &&
        token !== null &&
        (kiloApiWriteOperation ||
          kiloApiReadOperation ||
          kiloApiPrepareOperation ||
          kiloApiHistoryHydrateOperation ||
          historyHydratePath)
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
      // Hydration is its own authority: personal hydration stays personal-only, while a token
      // carrying an organization takes the organization-bound hydration route. Neither joins the
      // read/write selector.
      const kiloApiHistoryHydrateRoute:
        | 'sessions.history.hydrate'
        | 'sessions.history.hydrate.org'
        | null =
        kiloApiOperation === 'sessions.history.hydrate'
          ? signedOrg === undefined
            ? 'sessions.history.hydrate'
            : 'sessions.history.hydrate.org'
          : null;
      if (
        kiloApiHistoryHydrateRoute === 'sessions.history.hydrate' &&
        (signedOrg !== undefined || requestOrg !== undefined)
      ) {
        return buildTrpcErrorResponse(403, 'Session access denied', procedureName ?? undefined);
      }
      if (
        kiloApiHistoryHydrateRoute === 'sessions.history.hydrate.org' &&
        requestOrg !== undefined &&
        requestOrg !== signedOrg
      ) {
        return buildTrpcErrorResponse(
          403,
          'Organization does not match the credential',
          procedureName ?? undefined
        );
      }
      const kiloApiRoute = kiloApiHistoryHydrateRoute
        ? kiloApiHistoryHydrateRoute
        : kiloApiBaseRoute === null
          ? null
          : operationRouteName(kiloApiBaseRoute, signedOrg !== undefined);
      const kiloApiRequestOrg = kiloApiRoute?.endsWith('.org')
        ? (requestOrg ?? signedOrg)
        : undefined;
      if (
        kiloApiRoute !== null ||
        personalDelete !== null ||
        scopedDelete ||
        (c.req.method === 'GET' &&
          (readRoute !== null ||
            pendingInteractionsReadRoute ||
            previewOptionsReadRoute ||
            offersRead ||
            messageResultRead ||
            organizationHistoryHydrateRead ||
            personalRoute !== null ||
            environmentBuildRead !== undefined))
      ) {
        const env = cloudAgentFeedEnv(c.env);
        const waitUntil = (promise: Promise<unknown>) => executionCtx?.waitUntil(promise);
        // A forwarded mobile grant and a browser grant are separate audiences, so the token's
        // audience picks its gate; neither gate widens to the other's scope. Only a delete
        // request reads the claim.
        const personalDeleteForKiloApi =
          personalDelete !== null &&
          token !== null &&
          readRoutingClaims(token)?.audienceHint === 'kilo-api';
        const utsRoute: string =
          personalDelete !== null
            ? personalDelete
            : kiloApiRoute !== null
              ? kiloApiRoute
              : scopedDelete
                ? 'deleteWorktree'
                : messageResultRead
                  ? 'getMessageResult.org'
                  : organizationHistoryHydrateRead
                    ? 'getSessionMessagesPage.org'
                    : personalRoute !== null
                      ? personalRoute
                      : offersRead
                        ? 'getSandboxSelectionOptions'
                        : readRoute !== null
                          ? readRoute.route
                          : previewOptionsReadRoute
                            ? 'getPreviewOptions'
                            : environmentBuildRead !== undefined
                              ? environmentBuildRead
                              : 'getPendingInteractions';
        legacyRoute = utsRoute;
        const decision =
          personalDelete !== null
            ? personalDeleteForKiloApi
              ? await kiloApiGate.decide(token, env, personalDelete, waitUntil)
              : await cloudAgentGate.decide(token, env, personalDelete, waitUntil)
            : kiloApiRoute !== null
              ? await kiloApiGate.decide(token, env, kiloApiRoute, waitUntil, kiloApiRequestOrg)
              : scopedDelete
                ? await cloudAgentGate.decide(token, env, 'deleteWorktree', waitUntil)
                : messageResultRead
                  ? await cloudAgentGate.decide(token, env, 'getMessageResult.org', waitUntil)
                  : organizationHistoryHydrateRead
                    ? await cloudAgentGate.decide(
                        token,
                        env,
                        'getSessionMessagesPage.org',
                        waitUntil,
                        requestOrg ?? undefined
                      )
                    : personalRoute !== null
                      ? await cloudAgentGate.decide(token, env, personalRoute, waitUntil)
                      : offersRead
                        ? await cloudAgentGate.decide(
                            token,
                            env,
                            'getSandboxSelectionOptions',
                            waitUntil
                          )
                        : readRoute !== null
                          ? await cloudAgentGate.decide(
                              token,
                              env,
                              readRoute.route,
                              waitUntil,
                              readRoute.requestOrg
                            )
                          : previewOptionsReadRoute
                            ? await cloudAgentGate.decide(
                                token,
                                env,
                                'getPreviewOptions',
                                waitUntil
                              )
                            : environmentBuildRead !== undefined
                              ? await cloudAgentGate.decide(
                                  token,
                                  env,
                                  environmentBuildRead,
                                  waitUntil
                                )
                              : await cloudAgentGate.decide(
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
          const { userId, org } = decision.caller;
          // An interactive user token acting for an organization answers to that organization's
          // live SSO policy. Only the two forwarded `kilo-api` session operations select the
          // request's organization: every other route acts for the token's own organization, or
          // for a person and no organization at all, so an extra organization header is not a
          // tenant and does not reach the policy.
          const ssoOrganizationId =
            kiloApiBaseRoute === 'sessions.read' || kiloApiBaseRoute === 'sessions.write'
              ? (org ?? requestOrg ?? null)
              : org;
          // A header-selected `listPreviewServices` on a personal token defers its SSO
          // decision to the handler, which proves workspace ownership first: an outsider
          // must hear only "Workspace access denied", for an SSO-required and an open
          // organization alike, while a member still answers to the live policy.
          const deferListPreviewServicesSso =
            kiloApiBaseRoute === 'sessions.read' &&
            procedureName === 'listPreviewServices' &&
            org === null &&
            requestOrg !== undefined;
          // Both lookups start together, but the account answer is awaited first so a refused
          // account returns without waiting for a slow SSO policy read.
          const accountLookup = beginLookup(() =>
            findKiloUserPepper(c.env.HYPERDRIVE.connectionString, userId)
          );
          const ssoLookup =
            ssoOrganizationId !== null &&
            !deferListPreviewServicesSso &&
            isInteractiveUserUtsGrant(decision.claims)
              ? beginLookup(() =>
                  organizationSsoRefusal(
                    c,
                    ssoOrganizationId,
                    decision.claims,
                    procedureName ?? undefined
                  )
                )
              : null;
          const account = await accountLookup();
          // Keep the current app account check even while a block propagates to the UTS feed.
          if (!account || account.blocked) {
            return buildTrpcErrorResponse(
              401,
              'Invalid or expired token',
              procedureName ?? undefined
            );
          }
          const ssoRefused = ssoLookup === null ? null : await ssoLookup();
          if (ssoRefused !== null) return ssoRefused;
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
            if (kiloApiRoute === null) c.set('utsPersonalSessionReader', true);
          } else {
            // The handlers act for this user. The UTS token is never ctx.authToken: it is not a
            // Kilo credential, and code that verifies one must not receive it.
            c.set('userId', userId);
            c.set('utsSessionReaderUserId', userId);
            // The handler acts only for the exact organization the SSO decision answered for;
            // no other header or claim may become its tenant.
            if (ssoOrganizationId !== null) {
              c.set('utsSessionReaderOrganizationId', ssoOrganizationId);
            } else if (kiloApiRoute === null) {
              c.set('utsPersonalSessionReader', true);
            }
            if (kiloApiBaseRoute === 'sessions.prepare' && token !== null) {
              c.set('utsPrepareBearer', token);
            }
            if (kiloApiWriteOperation !== null && kiloApiRoute !== null && token !== null) {
              c.set('utsWriteBearer', token);
            }
          }
          observeUserAuth('cloud-agent-next', utsRoute, 'uts');
          return withInteractiveSessionSso(
            interactiveSessionSso(
              decision.claims,
              deferListPreviewServicesSso ? null : ssoOrganizationId
            ),
            next
          );
        }
      }

      // A UTS credential is accepted only by a route the gates above name: never read the legacy
      // secret or run the legacy verifier for one.
      if (family === 'uts') {
        logger.withFields({ reason: 'not_admitted' }).warn('Scoped token refused');
        return buildTrpcErrorResponse(401, 'Invalid or expired token', procedureName ?? undefined);
      }

      const nextAuthSecret = await readCloudAgentNextSecret(
        c.env,
        'NEXTAUTH_SECRET',
        executionCtx
      ).catch((error: unknown) => {
        if (secretReadFailure(error)?.retryable) throw error;
        return null;
      });
      result = await validateKiloToken(authHeader ?? null, {
        secret: nextAuthSecret,
        connectionString: c.env.HYPERDRIVE.connectionString,
        ...(cloudAgentAuthorityAllowed ? { allowCloudAgentAuthority: true } : {}),
      });
    } catch (error) {
      // A failed credential lookup (e.g. a database outage) is not an invalid credential.
      logger
        .withFields({ errorClass: error instanceof Error ? error.name : typeof error })
        .error('Authentication check unavailable');
      return buildTrpcErrorResponse(
        503,
        'Authentication is temporarily unavailable',
        procedureName ?? undefined
      );
    }

    if (!result.success) {
      if (result.unavailable) {
        return buildTrpcErrorResponse(503, result.error, procedureName ?? undefined);
      }
      logger.withFields({ error: result.error }).warn('Authentication failed');
      return buildTrpcErrorResponse(401, result.error, procedureName ?? undefined);
    }

    if (result.cloudAgentAuthority && !cloudAgentAuthorityAllowed) {
      return buildTrpcErrorResponse(403, 'Cloud Agent authority only permits scoped procedures');
    }

    const interactiveLegacyCredential = isInteractiveLegacyCredential(result);
    if (interactiveLegacyCredential && result.organizationId !== undefined) {
      let admitted: boolean;
      try {
        admitted = await admitsInteractiveOrganizationCredential(
          interactiveOrganizationSsoDb(c.env.HYPERDRIVE.connectionString),
          {
            organizationId: result.organizationId,
            amr: undefined,
            tokenOrganizationId: result.organizationId,
          }
        );
      } catch {
        return ssoRefusal(
          503,
          'Authentication is temporarily unavailable',
          procedureName ?? undefined
        );
      }
      if (!admitted) {
        return ssoRefusal(403, 'Session access denied', procedureName ?? undefined);
      }
    }

    if (result.tokenPurpose !== 'internal-service' && result.internalApiUse !== true) {
      observeUserAuth('cloud-agent-next', legacyRoute, 'legacy');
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

    if (!interactiveLegacyCredential) {
      await next();
      return;
    }
    return withInteractiveSessionSso(
      {
        amr: undefined,
        ...(result.organizationId !== undefined && {
          tokenOrganizationId: result.organizationId,
          admittedOrganizationId: result.organizationId,
        }),
      },
      next
    );
  }
);
