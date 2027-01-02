import {
  CLOUD_AGENT_NEXT_ALLOCATION_OFFERS_READ_SCOPE,
  CLOUD_AGENT_NEXT_HOSTED_WORKSPACE_SESSIONS_DELETE_PERSONAL_SCOPE,
  CLOUD_AGENT_NEXT_MESSAGE_RESULT_READ_SCOPE,
  CLOUD_AGENT_NEXT_ORG_MESSAGE_RESULT_READ_SCOPE,
  CLOUD_AGENT_NEXT_ORG_SESSION_HISTORY_HYDRATE_SCOPE,
  CLOUD_AGENT_NEXT_PENDING_INTERACTIONS_READ_SCOPE,
  CLOUD_AGENT_NEXT_PREVIEW_OPTIONS_READ_SCOPE,
  CLOUD_AGENT_NEXT_SESSIONS_DELETE_SCOPE,
  CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE,
  CLOUD_AGENT_NEXT_SESSIONS_WRITE_SCOPE,
  CLOUD_AGENT_NEXT_SESSION_HISTORY_HYDRATE_SCOPE,
  CLOUD_AGENT_NEXT_WORKTREES_DELETE_SOLE_SESSION_SCOPE,
  PERSONAL_RUNTIME_CONTROL_SCOPES,
  UTS_ENDPOINTS,
  resourceOriginOf,
  type PersonalRuntimeControl,
} from '@kilocode/uts-contracts';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { WORKTREE_CHAT_SCOPE } from '@kilocode/worker-utils/worktree-runtime-grant';
import {
  createUtsUserGate,
  utsEnvironmentOf,
  type UserBearerEnv,
  type UtsUserRoute,
} from '@kilocode/worker-uts-auth';
import {
  PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURE_NAMES,
  PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE,
  type PersonalEnvironmentBuildRead,
} from '../shared/personal-environment-build-read.js';

export function operationRoute(scope: string, org: 'forbidden' | 'required'): UtsUserRoute {
  return { scope, requiresSession: true, org };
}

/** The personal or organization-bound route name for one operation. */
export function operationRouteName<
  T extends 'sessions.read' | 'sessions.write' | 'sessions.prepare' | 'sessions.delete',
>(operation: T, organization: boolean): T | `${T}.org` {
  return organization ? `${operation}.org` : operation;
}

/**
 * One route per Cloud Agent control operation, and one for its organization-bound call. Each
 * request is issued exactly one of these scopes; a personal grant names no organization, an
 * organization-bound one names the request's organization. The hosted CLI uses the same route
 * names with its own `sessions.write` and `sessions.delete` scopes.
 */
const cloudAgentOperationRoutes = {
  'sessions.read': operationRoute(CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE, 'forbidden'),
  'sessions.delete': operationRoute(CLOUD_AGENT_NEXT_SESSIONS_DELETE_SCOPE, 'forbidden'),
  'sessions.read.org': operationRoute(CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE, 'required'),
  'sessions.write': operationRoute(CLOUD_AGENT_NEXT_SESSIONS_WRITE_SCOPE, 'forbidden'),
  'sessions.write.org': operationRoute(CLOUD_AGENT_NEXT_SESSIONS_WRITE_SCOPE, 'required'),
  'sessions.delete.org': operationRoute(CLOUD_AGENT_NEXT_SESSIONS_DELETE_SCOPE, 'required'),
} as const satisfies Record<string, UtsUserRoute>;

export const personalRuntimeControlRoutes = Object.fromEntries(
  Object.entries(PERSONAL_RUNTIME_CONTROL_SCOPES).map(([operation, scope]) => [
    operation,
    operationRoute(scope, 'forbidden'),
  ])
) as Readonly<Record<PersonalRuntimeControl, UtsUserRoute>>;

const personalDeleteRoutes = {
  deleteSession: cloudAgentOperationRoutes['sessions.delete'],
  deleteHostedWorkspaceSession: operationRoute(
    CLOUD_AGENT_NEXT_HOSTED_WORKSPACE_SESSIONS_DELETE_PERSONAL_SCOPE,
    'forbidden'
  ),
} as const satisfies Record<string, UtsUserRoute>;

const personalEnvironmentBuildRead = operationRoute(
  PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE,
  'forbidden'
);
const environmentBuildReaderRoutes = Object.fromEntries(
  PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURE_NAMES.map(
    procedure => [procedure, personalEnvironmentBuildRead] as const
  )
) as Readonly<Record<PersonalEnvironmentBuildRead, typeof personalEnvironmentBuildRead>>;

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

/** Effectful organization history hydration: the caller, request and session agree on org. */
const organizationSessionHistoryHydrate = operationRoute(
  CLOUD_AGENT_NEXT_ORG_SESSION_HISTORY_HYDRATE_SCOPE,
  'required'
);

const soleWorktreeDelete = operationRoute(
  CLOUD_AGENT_NEXT_WORKTREES_DELETE_SOLE_SESSION_SCOPE,
  'forbidden'
);

const worktreeChatCreateRoutes = {
  personal: operationRoute(WORKTREE_CHAT_SCOPE, 'forbidden'),
  organization: operationRoute(WORKTREE_CHAT_SCOPE, 'required'),
} as const satisfies Record<string, UtsUserRoute>;

const routes = {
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
} as const;

/**
 * The scopes the Worker advertises in RFC 9728 metadata, in their established order. The hosted
 * CLI's additional write and organization-delete routes are admitted by the same gate but are not
 * advertised here.
 */
export const advertisedCloudAgentScopes: readonly string[] = [
  CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE,
  CLOUD_AGENT_NEXT_SESSIONS_DELETE_SCOPE,
  CLOUD_AGENT_NEXT_HOSTED_WORKSPACE_SESSIONS_DELETE_PERSONAL_SCOPE,
  PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE,
  ...Object.values(PERSONAL_RUNTIME_CONTROL_SCOPES),
  CLOUD_AGENT_NEXT_PENDING_INTERACTIONS_READ_SCOPE,
  CLOUD_AGENT_NEXT_PREVIEW_OPTIONS_READ_SCOPE,
  CLOUD_AGENT_NEXT_MESSAGE_RESULT_READ_SCOPE,
  CLOUD_AGENT_NEXT_ORG_MESSAGE_RESULT_READ_SCOPE,
  CLOUD_AGENT_NEXT_ALLOCATION_OFFERS_READ_SCOPE,
  CLOUD_AGENT_NEXT_SESSION_HISTORY_HYDRATE_SCOPE,
  CLOUD_AGENT_NEXT_ORG_SESSION_HISTORY_HYDRATE_SCOPE,
  CLOUD_AGENT_NEXT_WORKTREES_DELETE_SOLE_SESSION_SCOPE,
  WORKTREE_CHAT_SCOPE,
];

const baseGate = createUtsUserGate({
  audience: CLOUD_AGENT_NEXT_AUDIENCE,
  routes,
});

/**
 * One gate per audience, built at module scope so its verifier and revocation-feed caches serve
 * every request of the isolate. Each route key names one exact capability and tenant shape; a
 * duplicate procedure that accepts two different scopes carries two entries (for example
 * `getMessageResult` for the personal read and `getMessageResult.org` for the organization-bound
 * one).
 */
export const cloudAgentGate: typeof baseGate = {
  ...baseGate,
  metadata(env: UserBearerEnv) {
    const environment = utsEnvironmentOf(env.environment);
    const resourceOrigin =
      environment === null ? null : resourceOriginOf(environment, CLOUD_AGENT_NEXT_AUDIENCE);
    if (environment === null || resourceOrigin === null || env.feed === undefined) {
      return Response.json(
        { error: 'not_found' },
        { status: 404, headers: { 'cache-control': 'no-store' } }
      );
    }
    return Response.json(
      {
        resource: resourceOrigin,
        authorization_servers: [UTS_ENDPOINTS[environment].issuer],
        bearer_methods_supported: ['header'],
        scopes_supported: [...new Set(advertisedCloudAgentScopes)],
      },
      { headers: { 'cache-control': 'public, max-age=300' } }
    );
  },
};
