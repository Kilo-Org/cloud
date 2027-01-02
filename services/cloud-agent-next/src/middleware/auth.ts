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
  CLOUD_AGENT_NEXT_ALLOCATION_OFFERS_READ_SCOPE,
  CLOUD_AGENT_NEXT_AUDIENCE,
  CLOUD_AGENT_NEXT_HOSTED_WORKSPACE_SESSIONS_DELETE_PERSONAL_SCOPE,
  CLOUD_AGENT_NEXT_MESSAGE_RESULT_READ_SCOPE,
  CLOUD_AGENT_NEXT_ORG_MESSAGE_RESULT_READ_SCOPE,
  CLOUD_AGENT_NEXT_ORG_SESSION_HISTORY_HYDRATE_SCOPE,
  CLOUD_AGENT_NEXT_PENDING_INTERACTIONS_READ_SCOPE,
  CLOUD_AGENT_NEXT_PREVIEW_OPTIONS_READ_SCOPE,
  CLOUD_AGENT_NEXT_SESSION_HISTORY_HYDRATE_SCOPE,
  CLOUD_AGENT_NEXT_SESSIONS_DELETE_SCOPE,
  CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE,
  CLOUD_AGENT_NEXT_WORKTREES_DELETE_SOLE_SESSION_SCOPE,
  KILO_API_AUDIENCE,
  KILO_API_CLOUD_AGENT_ORG_SESSION_HISTORY_HYDRATE_SCOPE,
  KILO_API_CLOUD_AGENT_SESSION_HISTORY_HYDRATE_SCOPE,
  KILO_API_CLOUD_AGENT_SESSIONS_READ_SCOPE,
  KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE,
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_UTS_SCOPES,
  ORGANIZATION_ID_HEADER,
  UTS_AUTOMATION_REQUEST_HEADER,
  isInteractiveLegacyCredential,
  isInteractiveUserUtsGrant,
  orgPendingInteractionsGrant,
} from '@kilocode/uts-contracts';
import { FEED_REFRESH_AFTER_MS, MAX_AUTHORIZATION_LENGTH } from '@kilocode/verify';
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
import {
  authCacheKey,
  createSingleFlightTtlCache,
  sortedUniqueAmrOrNull,
} from './auth-lookup-cache.js';

const AUTH_LOOKUP_CACHE_MAX_ENTRIES = 1024;
type KiloUserAccount = Awaited<ReturnType<typeof findKiloUserPepper>>;

const scopedAdmissionAccountCache = createSingleFlightTtlCache<KiloUserAccount>({
  maxEntries: AUTH_LOOKUP_CACHE_MAX_ENTRIES,
  ttlMs: FEED_REFRESH_AFTER_MS,
  shouldCache: account => account !== null && account !== undefined && !account.blocked,
});

const scopedAdmissionSsoCache = createSingleFlightTtlCache<boolean>({
  maxEntries: AUTH_LOOKUP_CACHE_MAX_ENTRIES,
  ttlMs: FEED_REFRESH_AFTER_MS,
  shouldCache: admitted => admitted === true,
});

/** Drops every positive scoped-admission decision cached in this isolate. */
export function clearScopedAdmissionCaches() {
  scopedAdmissionAccountCache.clear();
  scopedAdmissionSsoCache.clear();
}

function operationRoute<const Scope extends string, const Org extends 'forbidden' | 'required'>(
  scope: Scope,
  org: Org
): { readonly scope: Scope; readonly requiresSession: true; readonly org: Org } {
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
  'sessions.read': operationRoute(CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE, 'forbidden'),
  'sessions.delete': operationRoute(CLOUD_AGENT_NEXT_SESSIONS_DELETE_SCOPE, 'forbidden'),
  'sessions.read.org': operationRoute(CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE, 'required'),
} as const satisfies Record<string, UtsUserRoute>;

/**
 * Web forwards the caller's `kilo-api` grant, not a Worker token. Each operation admits only
 * its own scope; every other route stays on the `cloud-agent-next` gate.
 */
const kiloApiOperationRoutes = {
  'allocation-offers.org': operationRoute(KILO_API_UTS_SCOPES.cloudAgentSessionsRead, 'required'),
  'review-offers.org': operationRoute(KILO_API_UTS_SCOPES.codeReviewsWrite, 'required'),
  'sessions.read': operationRoute(KILO_API_CLOUD_AGENT_SESSIONS_READ_SCOPE, 'forbidden'),
  'sessions.write': operationRoute(KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE, 'forbidden'),
  // Preparation is the one write with no session yet; it carries the same write grant and the
  // Worker records the credential for the session it creates.
  'sessions.prepare': operationRoute(KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE, 'forbidden'),
  'sessions.read.org': operationRoute(KILO_API_CLOUD_AGENT_SESSIONS_READ_SCOPE, 'required'),
  'sessions.write.org': operationRoute(KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE, 'required'),
  'sessions.prepare.org': operationRoute(KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE, 'required'),
  // The effectful personal hydrator. Its own authority, never the passive read scope.
  'sessions.history.hydrate': operationRoute(
    KILO_API_CLOUD_AGENT_SESSION_HISTORY_HYDRATE_SCOPE,
    'forbidden'
  ),
  // Organization-bound history hydration stays separate from passive reads and personal
  // hydration; the route takes the token's organization and the request organization together.
  'sessions.history.hydrate.org': operationRoute(
    KILO_API_CLOUD_AGENT_ORG_SESSION_HISTORY_HYDRATE_SCOPE,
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

const pendingInteractionsRead = operationRoute(
  CLOUD_AGENT_NEXT_PENDING_INTERACTIONS_READ_SCOPE,
  'forbidden'
);

const previewOptionsRead = operationRoute(CLOUD_AGENT_NEXT_PREVIEW_OPTIONS_READ_SCOPE, 'forbidden');

const orgMessageResultRead = operationRoute(
  CLOUD_AGENT_NEXT_ORG_MESSAGE_RESULT_READ_SCOPE,
  'required'
);

const allocationOffersRead = operationRoute(
  CLOUD_AGENT_NEXT_ALLOCATION_OFFERS_READ_SCOPE,
  'required'
);

const personalMessageResultRead = operationRoute(
  CLOUD_AGENT_NEXT_MESSAGE_RESULT_READ_SCOPE,
  'forbidden'
);

/** Effectful: a first page imports the session's stored history before it is read. */
const personalSessionHistoryHydrate = operationRoute(
  CLOUD_AGENT_NEXT_SESSION_HISTORY_HYDRATE_SCOPE,
  'forbidden'
);

/** Effectful organization history hydration: the credential, request and session agree on org. */
const organizationSessionHistoryHydrate = operationRoute(
  CLOUD_AGENT_NEXT_ORG_SESSION_HISTORY_HYDRATE_SCOPE,
  'required'
);

const soleWorktreeDelete = operationRoute(
  CLOUD_AGENT_NEXT_WORKTREES_DELETE_SOLE_SESSION_SCOPE,
  'forbidden'
);

const personalDeleteRoutes = {
  deleteSession: cloudAgentOperationRoutes['sessions.delete'],
  deleteHostedWorkspaceSession: operationRoute(
    CLOUD_AGENT_NEXT_HOSTED_WORKSPACE_SESSIONS_DELETE_PERSONAL_SCOPE,
    'forbidden'
  ),
} as const satisfies Record<string, UtsUserRoute>;

/**
 * Mobile holds a `kilo-api` Cloud Agent write grant, so the personal delete procedures accept
 * it beside the browser grant. Each handler still requires the caller to own the target, and the
 * `org: 'forbidden'` routes keep organization-bound deletes on the `cloud-agent-next` gate.
 */
const kiloApiPersonalDeleteRoutes = {
  deleteSession: operationRoute(KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE, 'forbidden'),
  deleteHostedWorkspaceSession: operationRoute(
    KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE,
    'forbidden'
  ),
  deleteWorktree: operationRoute(KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE, 'forbidden'),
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
    pathname === '/trpc/getWorkspaceSnapshotRecovery' ||
    pathname === '/trpc/listWorkspaceArtifacts' ||
    pathname === '/trpc/getWorkspaceArtifactDownloadUrl';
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
  audience: CLOUD_AGENT_NEXT_AUDIENCE,
  routes: {
    ...cloudAgentOperationRoutes,
    ...personalDeleteRoutes,
    ...environmentBuildReaderRoutes,
    ...personalRuntimeControlRoutes,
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
  audience: KILO_API_AUDIENCE,
  routes: {
    ...kiloApiOperationRoutes,
    ...orgPendingInteractionsRoutes,
    ...kiloApiPersonalDeleteRoutes,
  },
});

export function sessionReaderResourceMetadata(c: Context<HonoContext>) {
  const response = cloudAgentGate.metadata(cloudAgentFeedEnv(c.env));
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
 * refuses it, 503 when the policy cannot be read, and null when the policy admits it. This
 * helper always reads the live policy for the organization id and proof it is given; callers
 * must gate on an interactive user grant and an explicit organization id, and never send a
 * workload or delegated grant here, since those carry their own admission.
 *
 * `tokenOrganizationId` is the payer the credential binds, when it binds one, and
 * `ssoOrganizationId` the WorkOS organization it signed through, when its token names one: a
 * session signed for another payer never stands as this organization's proof.
 */
async function organizationSsoRefusal(
  c: Context<HonoContext>,
  organizationId: string,
  proof: ReturnType<typeof interactiveOrganizationSsoProof>,
  procedure: string | undefined,
  cache: boolean
): Promise<Response | null> {
  const connectionString = c.env.HYPERDRIVE.connectionString;
  let admitted: boolean;
  try {
    if (cache) {
      const key = authCacheKey([
        connectionString,
        organizationId.toLowerCase(),
        sortedUniqueAmrOrNull(proof.amr),
        proof.tokenOrganizationId ?? null,
        proof.ssoOrganizationId ?? null,
      ]);
      admitted = await scopedAdmissionSsoCache.getOrLoad(key, () =>
        admitsInteractiveOrganizationCredential(interactiveOrganizationSsoDb(connectionString), {
          organizationId,
          ...proof,
        })
      );
    } else {
      admitted = await admitsInteractiveOrganizationCredential(
        interactiveOrganizationSsoDb(connectionString),
        {
          organizationId,
          ...proof,
        }
      );
    }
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

type CloudAgentGateRoute = Parameters<typeof cloudAgentGate.decide>[2];
type KiloApiGateRoute = Parameters<typeof kiloApiGate.decide>[2];
type KiloAccount = NonNullable<Awaited<ReturnType<typeof findKiloUserPepper>>>;
type ExecutionContext = ReturnType<typeof requestContext>;

type ScopedAdmission = {
  userId: string;
  callerOrg: string | null;
  account: KiloAccount;
  ssoOrganizationId: string | null;
};

type ScopedRoutePlan = {
  gate:
    | { name: 'cloud-agent'; route: CloudAgentGateRoute; requestOrg?: string }
    | { name: 'kilo-api'; route: KiloApiGateRoute; requestOrg?: string };
  observeRoute: string;
  procedure: string | undefined;
  refusalLog?: string;
  legacyRoute?: string;
  requireUnexpired?: boolean;
  requirePepper?: boolean;
  beforeLookups?: (
    c: Context<HonoContext>,
    executionCtx: ExecutionContext
  ) => Promise<Response | null>;
  ssoOrganizationId: (callerOrg: string | null) => string | null;
  deferListPreviewServicesSso?: boolean;
  bind: (c: Context<HonoContext>, admitted: ScopedAdmission) => Response | null;
};

type ScopedRouteResolution =
  | { kind: 'response'; response: Response }
  | { kind: 'route'; route: ScopedRoutePlan }
  | { kind: 'none' };

function bindSessionReaderContext(
  c: Context<HonoContext>,
  admitted: ScopedAdmission,
  options: { kiloApiRoute: string | null; prepareBearer?: string; writeBearer?: string }
): Response | null {
  c.set('userId', admitted.userId);
  c.set('utsSessionReaderUserId', admitted.userId);
  if (admitted.ssoOrganizationId !== null) {
    c.set('utsSessionReaderOrganizationId', admitted.ssoOrganizationId);
  } else if (options.kiloApiRoute === null) {
    c.set('utsPersonalSessionReader', true);
  }
  if (options.prepareBearer !== undefined) c.set('utsPrepareBearer', options.prepareBearer);
  if (options.writeBearer !== undefined) c.set('utsWriteBearer', options.writeBearer);
  return null;
}

function rejectScopedRoute(response: Response): ScopedRouteResolution {
  return { kind: 'response', response };
}

/** Resolves a scoped-token route, or `none` to leave the request to the legacy/unadmitted path. */
function resolveScopedRoute(input: {
  c: Context<HonoContext>;
  url: URL;
  pathname: string;
  procedureName: string | null;
  token: string | null;
  family: 'legacy' | 'uts' | null;
  requestOrg: string | undefined;
  botRoute: ReturnType<typeof readRoutingClaims>;
}): ScopedRouteResolution {
  const { c, url, pathname, procedureName, token, family, requestOrg, botRoute } = input;
  const routePlan = (
    route: Pick<ScopedRoutePlan, 'gate' | 'observeRoute' | 'bind'> & Partial<ScopedRoutePlan>
  ): ScopedRouteResolution => ({
    kind: 'route',
    route: {
      procedure: procedureName ?? undefined,
      refusalLog: 'Session reader authentication refused',
      legacyRoute: route.observeRoute,
      ssoOrganizationId: callerOrg => callerOrg,
      ...route,
    },
  });

  if (
    family === 'uts' &&
    token !== null &&
    c.req.method === 'POST' &&
    pathname === '/trpc/createWorktreeChat' &&
    url.search === ''
  ) {
    const routeName =
      requestOrg === undefined ? 'worktreeChatCreate.personal' : 'worktreeChatCreate.organization';
    return routePlan({
      gate: { name: 'cloud-agent', route: routeName, requestOrg },
      observeRoute: routeName,
      refusalLog: 'Worktree chat admission refused',
      legacyRoute: undefined,
      requireUnexpired: true,
      requirePepper: true,
      bind: (c, admitted) => {
        // The verified account, pepper and proved organization travel only as this in-process admission.
        c.set('userId', admitted.userId);
        c.set(
          'worktreeChatAdmission',
          createWorktreeChatAdmission({
            userId: admitted.userId,
            pepper: admitted.account.pepper,
            organizationId: admitted.callerOrg,
          })
        );
        return null;
      },
    });
  }

  if (family === 'uts' && token !== null && pathname === '/trpc/getPendingInteractions') {
    const routing = readRoutingClaims(token);
    if (routing?.audienceHint === 'kilo-api') {
      if (c.req.method !== 'GET' || url.searchParams.has('batch')) {
        return rejectScopedRoute(
          buildTrpcErrorResponse(400, 'Expected one query', 'getPendingInteractions')
        );
      }
      const route =
        routing.claims?.scope === KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE
          ? 'mobile'
          : routing.claims?.scope === KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE
            ? 'mcp'
            : null;
      if (route === null || requestOrg === undefined) {
        return rejectScopedRoute(
          buildTrpcErrorResponse(403, 'Session access denied', 'getPendingInteractions')
        );
      }
      const organizationId = requestOrg;
      return routePlan({
        gate: { name: 'kilo-api', route, requestOrg: organizationId },
        observeRoute: 'pending_interactions',
        procedure: 'getPendingInteractions',
        refusalLog: undefined,
        legacyRoute: undefined,
        ssoOrganizationId: () => organizationId,
        beforeLookups: async (c, executionCtx) => {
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
          // A refused service proof must stay cheap: no account or SSO lookup runs until it is
          // admitted.
          const service = await verifyServiceToken(
            c.env,
            serviceAuthorization ?? null,
            ORG_PENDING_INTERACTIONS_FORWARD,
            executionCtx
          );
          return service.ok
            ? null
            : sessionReaderRefusal(service.response, 'getPendingInteractions');
        },
        bind: (c, admitted) => {
          c.set('userId', admitted.userId);
          c.set('utsSessionReaderUserId', admitted.userId);
          c.set('utsOrgPendingInteractionsOrganizationId', organizationId);
          return null;
        },
      });
    }
  }

  const method = c.req.method;
  const unbatchedPost = method === 'POST' && url.search === '';
  const cloudAgentRoutePlan = (
    route: Extract<ScopedRoutePlan['gate'], { name: 'cloud-agent' }>['route'],
    requestOrg?: string
  ): ScopedRouteResolution =>
    routePlan({
      gate: { name: 'cloud-agent', route, requestOrg },
      observeRoute: route,
      bind: (c, admitted) => bindSessionReaderContext(c, admitted, { kiloApiRoute: null }),
    });

  if (
    unbatchedPost &&
    (procedureName === 'deleteSession' ||
      procedureName === 'deleteHostedWorkspaceSession' ||
      procedureName === 'deleteWorktree') &&
    pathname === `/trpc/${procedureName}`
  ) {
    // The token's audience picks its delete gate; neither gate widens to the other's scope.
    const kiloApiAudience = token !== null && readRoutingClaims(token)?.audienceHint === 'kilo-api';
    return routePlan({
      gate: kiloApiAudience
        ? { name: 'kilo-api', route: procedureName }
        : { name: 'cloud-agent', route: procedureName },
      observeRoute: procedureName,
      bind: (c, admitted) => {
        if (procedureName === 'deleteSession') {
          c.set('utsSessionDeleteUserId', admitted.userId);
        } else if (procedureName === 'deleteWorktree') {
          c.set('utsSoleWorktreeDeleteUserId', admitted.userId);
        } else {
          c.set('utsHostedWorkspaceDeleteUserId', admitted.userId);
        }
        return null;
      },
    });
  }

  const readRoute = readRouteOf(pathname, requestOrg);
  const kiloApiOperation:
    | 'sessions.prepare'
    | 'sessions.write'
    | 'sessions.read'
    | 'sessions.history.hydrate'
    | null =
    family !== 'uts' || token === null
      ? null
      : method === 'POST'
        ? procedureName === 'prepareSession' && pathname === '/trpc/prepareSession'
          ? 'sessions.prepare'
          : procedureName !== null &&
              pathname === `/trpc/${procedureName}` &&
              kiloApiWriteSessionKey(procedureName) !== undefined
            ? 'sessions.write'
            : null
        : method === 'GET'
          ? readRoute !== null
            ? 'sessions.read'
            : pathname === '/trpc/getSessionMessagesPage' ||
                pathname === '/trpc/getSessionToolPartDetail'
              ? 'sessions.history.hydrate'
              : null
          : null;
  const kiloApiRouting =
    kiloApiOperation === null || token === null
      ? undefined
      : (botRoute ?? readRoutingClaims(token));
  const kiloApiClaims = kiloApiRouting?.claims;
  const kiloApiClaimsOrg = kiloApiClaims?.org;
  const kiloApiGrantOperation =
    kiloApiClaims === undefined || kiloApiRouting?.audienceHint !== 'kilo-api'
      ? null
      : kiloApiOperation;
  // sendMessage may look up the model through getSession before submitting a new turn.
  const kiloApiBaseRoute: 'sessions.read' | 'sessions.write' | 'sessions.prepare' | null =
    kiloApiGrantOperation === 'sessions.read' &&
    pathname === '/trpc/getSession' &&
    kiloApiClaims?.scope === KILO_API_CLOUD_AGENT_SESSIONS_WRITE_SCOPE
      ? 'sessions.write'
      : kiloApiGrantOperation === 'sessions.read' ||
          kiloApiGrantOperation === 'sessions.write' ||
          kiloApiGrantOperation === 'sessions.prepare'
        ? kiloApiGrantOperation
        : null;
  if (
    kiloApiBaseRoute !== null &&
    kiloApiClaimsOrg !== undefined &&
    requestOrg !== undefined &&
    requestOrg !== kiloApiClaimsOrg
  ) {
    return rejectScopedRoute(
      buildTrpcErrorResponse(
        403,
        'Organization does not match the credential',
        procedureName ?? undefined
      )
    );
  }
  // Hydration is its own authority: personal hydration stays personal-only, while a token
  // carrying an organization takes the organization-bound hydration route. Neither joins the
  // read/write selector.
  const kiloApiHistoryHydrateRoute:
    | 'sessions.history.hydrate'
    | 'sessions.history.hydrate.org'
    | null =
    kiloApiGrantOperation === 'sessions.history.hydrate'
      ? kiloApiClaimsOrg === undefined
        ? 'sessions.history.hydrate'
        : 'sessions.history.hydrate.org'
      : null;
  if (
    kiloApiHistoryHydrateRoute === 'sessions.history.hydrate' &&
    (kiloApiClaimsOrg !== undefined || requestOrg !== undefined)
  ) {
    return rejectScopedRoute(
      buildTrpcErrorResponse(403, 'Session access denied', procedureName ?? undefined)
    );
  }
  if (
    kiloApiHistoryHydrateRoute === 'sessions.history.hydrate.org' &&
    requestOrg !== undefined &&
    requestOrg !== kiloApiClaimsOrg
  ) {
    return rejectScopedRoute(
      buildTrpcErrorResponse(
        403,
        'Organization does not match the credential',
        procedureName ?? undefined
      )
    );
  }
  if (kiloApiGrantOperation !== null) {
    const kiloApiRoute = kiloApiHistoryHydrateRoute
      ? kiloApiHistoryHydrateRoute
      : kiloApiBaseRoute === null
        ? null
        : operationRouteName(kiloApiBaseRoute, kiloApiClaimsOrg !== undefined);
    if (kiloApiRoute !== null) {
      const relayOrganization =
        kiloApiBaseRoute === 'sessions.read' || kiloApiBaseRoute === 'sessions.write';
      return routePlan({
        gate: {
          name: 'kilo-api',
          route: kiloApiRoute,
          requestOrg: kiloApiRoute.endsWith('.org') ? kiloApiClaimsOrg : undefined,
        },
        observeRoute: kiloApiRoute,
        // Only forwarded read/write session operations select the request's organization.
        ssoOrganizationId: callerOrg =>
          relayOrganization ? (callerOrg ?? requestOrg ?? null) : callerOrg,
        // A personal header-selected preview read defers its SSO decision to the handler.
        deferListPreviewServicesSso:
          kiloApiBaseRoute === 'sessions.read' &&
          procedureName === 'listPreviewServices' &&
          requestOrg !== undefined,
        bind: (c, admitted) =>
          bindSessionReaderContext(c, admitted, {
            kiloApiRoute,
            prepareBearer:
              kiloApiBaseRoute === 'sessions.prepare' && token !== null ? token : undefined,
            writeBearer:
              kiloApiOperation === 'sessions.write' && token !== null ? token : undefined,
          }),
      });
    }
  }

  if (method !== 'GET') return { kind: 'none' };

  if (pathname === '/trpc/getMessageResult' || pathname === '/trpc/getSessionMessagesPage') {
    const messageResult = pathname === '/trpc/getMessageResult';
    // An organization-bearing token takes the organization route and every other token the
    // personal one; neither route falls back to the other's scope.
    const tokenOrg =
      family === 'uts' && token !== null ? readRoutingClaims(token)?.claims?.org : undefined;
    if (tokenOrg !== undefined) {
      return cloudAgentRoutePlan(
        messageResult ? 'getMessageResult.org' : 'getSessionMessagesPage.org',
        messageResult ? undefined : requestOrg
      );
    }
    const route = messageResult ? 'getMessageResult' : 'getSessionMessagesPage';
    return routePlan({
      gate: { name: 'cloud-agent', route },
      observeRoute: route,
      bind: (c, admitted) => {
        if (admitted.callerOrg !== null || requestOrg !== undefined) {
          return buildTrpcErrorResponse(403, 'Session access denied', procedureName ?? undefined);
        }
        return bindSessionReaderContext(c, admitted, { kiloApiRoute: null });
      },
    });
  }
  if (pathname === '/trpc/getSandboxSelectionOptions') {
    const routing = family === 'uts' && token !== null ? readRoutingClaims(token) : undefined;
    const gate: ScopedRoutePlan['gate'] =
      routing?.audienceHint === 'kilo-api'
        ? {
            name: 'kilo-api',
            route:
              routing.claims?.scope === KILO_API_UTS_SCOPES.codeReviewsWrite
                ? 'review-offers.org'
                : 'allocation-offers.org',
            requestOrg,
          }
        : { name: 'cloud-agent', route: 'getSandboxSelectionOptions' };
    return routePlan({
      gate,
      observeRoute: gate.route,
      bind: (c, admitted) => {
        if (admitted.callerOrg === null) {
          return buildTrpcErrorResponse(403, 'Offers access denied', procedureName ?? undefined);
        }
        c.set('utsAllocationOffersUserId', admitted.userId);
        c.set('utsAllocationOffersOrganizationId', admitted.callerOrg);
        if (gate.route === 'review-offers.org') c.set('utsReviewOffersOnly', true);
        return null;
      },
    });
  }
  if (readRoute !== null) return cloudAgentRoutePlan(readRoute.route, readRoute.requestOrg);
  if (pathname === '/trpc/getPreviewOptions') return cloudAgentRoutePlan('getPreviewOptions');
  const environmentBuildRead = PERSONAL_ENVIRONMENT_BUILD_READ_PATHS[pathname];
  if (environmentBuildRead !== undefined) {
    if (environmentBuildRead === 'getEnvironmentBuildStatus') {
      const routing = family === 'uts' && token !== null ? readRoutingClaims(token) : undefined;
      if (routing?.audienceHint === 'kilo-api') {
        if (url.searchParams.has('batch')) return { kind: 'none' };
        const sessionReaderRoute = 'sessions.read' as const;
        return routePlan({
          gate: { name: 'kilo-api', route: sessionReaderRoute },
          observeRoute: sessionReaderRoute,
          ssoOrganizationId: callerOrg => callerOrg ?? requestOrg ?? null,
          bind: (c, admitted) =>
            bindSessionReaderContext(c, admitted, { kiloApiRoute: sessionReaderRoute }),
        });
      }
    }
    return routePlan({
      gate: { name: 'cloud-agent', route: environmentBuildRead },
      observeRoute: environmentBuildRead,
      bind: (c, admitted) => {
        c.set('utsEnvironmentBuildReadUserId', admitted.userId);
        return null;
      },
    });
  }
  if (pathname === '/trpc/getPendingInteractions') {
    return cloudAgentRoutePlan('getPendingInteractions');
  }
  return { kind: 'none' };
}

/** Runs one resolved scoped route through the shared admission pipeline. */
async function admitScopedRoute(
  c: Context<HonoContext>,
  executionCtx: ExecutionContext,
  plan: ScopedRoutePlan,
  token: string | null,
  next: Next
): Promise<Response | void | null> {
  const env = cloudAgentFeedEnv(c.env);
  const waitUntil = (promise: Promise<unknown>) => executionCtx?.waitUntil(promise);
  const decision =
    plan.gate.name === 'kilo-api'
      ? await kiloApiGate.decide(token, env, plan.gate.route, waitUntil, plan.gate.requestOrg)
      : await cloudAgentGate.decide(token, env, plan.gate.route, waitUntil, plan.gate.requestOrg);
  if (decision.kind === 'refused') {
    if (plan.refusalLog !== undefined) {
      logger.withFields({ reason: decision.reason }).warn(plan.refusalLog);
    }
    return sessionReaderRefusal(decision.response, plan.procedure);
  }
  if (decision.kind !== 'uts') {
    return plan.legacyRoute === undefined
      ? buildTrpcErrorResponse(401, 'Invalid or expired token', plan.procedure)
      : null;
  }
  // The shared verifier tolerates a 60 s clock skew, so refuse an already-expired token where
  // the route requires it: a worktree create must not run on a credential past its own `exp`.
  if (plan.requireUnexpired && decision.claims.exp <= Math.floor(Date.now() / 1000)) {
    return buildTrpcErrorResponse(401, 'Invalid or expired token', plan.procedure);
  }
  if (plan.beforeLookups !== undefined) {
    const refused = await plan.beforeLookups(c, executionCtx);
    if (refused !== null) return refused;
  }
  const { userId, org } = decision.caller;
  const ssoOrganizationId = plan.ssoOrganizationId(org);
  const deferListPreviewServicesSso = plan.deferListPreviewServicesSso === true && org === null;
  // Both lookups start together, but the account answer is awaited first so a refused account
  // returns without waiting for a slow SSO policy read.
  const connectionString = c.env.HYPERDRIVE.connectionString;
  const accountLookup = beginLookup(() =>
    scopedAdmissionAccountCache.getOrLoad(authCacheKey([connectionString, userId]), () =>
      findKiloUserPepper(connectionString, userId)
    )
  );
  const ssoLookup =
    ssoOrganizationId !== null &&
    !deferListPreviewServicesSso &&
    isInteractiveUserUtsGrant(decision.claims)
      ? beginLookup(() =>
          organizationSsoRefusal(
            c,
            ssoOrganizationId,
            interactiveOrganizationSsoProof(decision.claims),
            plan.procedure,
            true
          )
        )
      : null;
  const account = await accountLookup();
  // Keep the current app account check even while a block propagates to the UTS feed. A null
  // pepper cannot seal a worktree destination authority, so refuse it before the handler writes.
  if (!account || account.blocked || (plan.requirePepper === true && account.pepper === null)) {
    return buildTrpcErrorResponse(401, 'Invalid or expired token', plan.procedure);
  }
  const ssoRefused = ssoLookup === null ? null : await ssoLookup();
  if (ssoRefused !== null) return ssoRefused;
  const refused = plan.bind(c, {
    userId,
    callerOrg: org,
    account,
    ssoOrganizationId,
  });
  if (refused !== null) return refused;
  observeUserAuth('cloud-agent-next', plan.observeRoute, 'uts');
  return withInteractiveSessionSso(
    interactiveSessionSso(decision.claims, deferListPreviewServicesSso ? null : ssoOrganizationId),
    next
  );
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
      let requestOrg: string | undefined;
      if (rawRequestOrg !== undefined) {
        const canonicalOrg = canonicalOrganizationId(rawRequestOrg);
        if (canonicalOrg === null) {
          if (family === 'uts') {
            return buildTrpcErrorResponse(
              400,
              'Invalid organization id',
              procedureName ?? undefined
            );
          }
        } else {
          requestOrg = canonicalOrg;
        }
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
      const resolution = resolveScopedRoute({
        c,
        url,
        pathname,
        procedureName,
        token,
        family,
        requestOrg,
        botRoute,
      });
      if (resolution.kind === 'response') return resolution.response;
      if (resolution.kind === 'route') {
        if (resolution.route.legacyRoute !== undefined) {
          legacyRoute = resolution.route.legacyRoute;
        }
        const admission = await admitScopedRoute(c, executionCtx, resolution.route, token, next);
        if (admission !== null) return admission;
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
    const legacySsoProof =
      result.ssoOrganizationId !== undefined
        ? { amr: ['sso'] as const, ssoOrganizationId: result.ssoOrganizationId }
        : { amr: undefined };
    if (interactiveLegacyCredential && result.organizationId !== undefined) {
      const refused = await organizationSsoRefusal(
        c,
        result.organizationId,
        { ...legacySsoProof, tokenOrganizationId: result.organizationId },
        procedureName ?? undefined,
        false
      );
      if (refused !== null) return refused;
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
        ...legacySsoProof,
        ...(result.organizationId !== undefined && {
          tokenOrganizationId: result.organizationId,
          admittedOrganizationId: result.organizationId,
        }),
      },
      next
    );
  }
);
