import {
  CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE,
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

/**
 * One route per Cloud Agent control operation, and one for its organization-bound call. Each
 * request is issued exactly one of these scopes; a personal grant names no organization, an
 * organization-bound one names the request's organization. The hosted CLI uses the same route
 * names with its own `sessions.write` and `sessions.delete` scopes.
 */
const cloudAgentOperationRoutes = {
  'sessions.read': operationRoute(CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE, 'forbidden'),
  'sessions.delete': operationRoute('cloud-agent-next:sessions.delete', 'forbidden'),
  'sessions.read.org': operationRoute(CLOUD_AGENT_NEXT_SESSIONS_READ_SCOPE, 'required'),
  'sessions.write': operationRoute('cloud-agent-next:sessions.write', 'forbidden'),
  'sessions.write.org': operationRoute('cloud-agent-next:sessions.write', 'required'),
  'sessions.delete.org': operationRoute('cloud-agent-next:sessions.delete', 'required'),
} as const satisfies Record<string, UtsUserRoute>;

export const personalRuntimeControlRoutes = Object.fromEntries(
  Object.entries(PERSONAL_RUNTIME_CONTROL_SCOPES).map(([operation, scope]) => [
    operation,
    { scope, requiresSession: true, org: 'forbidden' } as const,
  ])
) as Readonly<Record<PersonalRuntimeControl, UtsUserRoute>>;

const personalDeleteRoutes = {
  deleteSession: cloudAgentOperationRoutes['sessions.delete'],
  deleteHostedWorkspaceSession: {
    scope: 'cloud-agent-next:hosted-workspace-sessions.delete-personal',
    requiresSession: true,
    org: 'forbidden',
  },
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

/** Effectful organization history hydration: the caller, request and session agree on org. */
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
  'cloud-agent-next:sessions.delete',
  'cloud-agent-next:hosted-workspace-sessions.delete-personal',
  PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE,
  ...Object.values(PERSONAL_RUNTIME_CONTROL_SCOPES),
  'cloud-agent-next:pending-interactions.read',
  'cloud-agent-next:preview-options.read',
  'cloud-agent-next:message-result.read',
  'cloud-agent-next:org-message-result.read',
  'cloud-agent-next:allocation-offers.read',
  'cloud-agent-next:session-history.hydrate',
  'cloud-agent-next:org-session-history.hydrate',
  'cloud-agent-next:worktrees.delete-sole-session',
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
