import { EXTENSION_UTS_SCOPES } from './uts-scopes';
import type { ExtensionUtsScope } from './uts-scopes';
import { utsOrgAccessToken } from './uts-org-session';
import { utsAccessToken } from './uts-session';
import type { UtsAccount } from './uts-session';
import type { UtsTarget } from './uts-target';

/**
 * The signed-in account as the panel shows and keys it: a display address and the credential
 * identity, never a bearer (`auth.identity` is the grant id, not a token).
 */
export interface SignedInAccount {
  readonly email: string | undefined;
  readonly identity: string;
}

/**
 * What the shipped panel needs from its account: the origin every product request goes to, a
 * stable identity for cache keys, and a way to get the access token one receiver checks.
 */
export interface AccountCredential {
  /** The product origin. A UTS session pins it to the selected target's Kilo API resource. */
  readonly apiBaseUrl: string;
  readonly identity: string;
  /**
   * One token for the receiver the call reaches. A selected organization's procedure names its
   * path, which selects that organization's grant instead of the personal one.
   */
  readonly tokenFor: (scope: ExtensionUtsScope, path?: string) => Promise<string>;
}

/*
 * Personal-router procedures the server binds to the requested organization: called with an
 * `organizationId`, they accept only that organization's grant. Every other personal-router
 * procedure (`activeSessions.createWebTicket`, `activeSessions.listInstances`,
 * `cliSessionsV2.delete`, `cliSessionsV2.getSharedSession`, `cloudAgentNext.*`,
 * `modelPreferences.*`) takes the personal grant.
 */
const ORGANIZATION_BOUND_PROCEDURES = {
  'activeSessions.list': true,
  'cliSessionsV2.get': true,
  'cliSessionsV2.getSessionMessages': true,
  'cliSessionsV2.getSessionMessagesPage': true,
  'cliSessionsV2.getWithRuntimeState': true,
  'cliSessionsV2.list': true,
  'cliSessionsV2.recentRepositories': true,
  'cliSessionsV2.rename': true,
  'cliSessionsV2.search': true,
  'cliSessionsV2.share': true,
  'cliSessionsV2.unshare': true,
} as const;

/** The path a selected organization's session stream ticket request names for its token. */
export const ORGANIZATION_STREAM_TICKET_PATH = 'organizations.cloudAgentNext.streamTicket';

/** Whether a call must carry the selected organization's grant instead of the personal one. */
export const isOrganizationProcedure = (path: string | undefined): boolean =>
  path !== undefined &&
  (path.startsWith('organizations.cloudAgentNext.') ||
    Object.hasOwn(ORGANIZATION_BOUND_PROCEDURES, path));

/**
 * The UTS credential of one confirmed grant. The grant id is part of the cache identity, so a
 * sign-in as another account can never reuse the previous account's caches, and a token request
 * made by a stale caller is refused instead of answering with the current account's bearer.
 */
// eslint-disable-next-line max-params -- target, account, abort signal and the selected organization are separate inputs
export const utsCredential = (
  target: UtsTarget,
  account: UtsAccount,
  signal?: AbortSignal,
  organization?: { readonly account: UtsAccount; readonly organizationId: string }
): AccountCredential => ({
  apiBaseUrl: target.apiBaseUrl,
  identity: `uts:${account.grantId}`,
  tokenFor: (scope, path) => {
    const controller = signal ?? new AbortController().signal;
    return organization !== undefined && isOrganizationProcedure(path)
      ? utsOrgAccessToken(
          target,
          account.subject,
          organization.organizationId,
          scope,
          organization.account,
          controller
        )
      : utsAccessToken(target, scope, { account, signal: controller });
  },
});

/*
 * The scope a tRPC Cloud Agent procedure needs: personal transcript pages that may hydrate stored
 * history take the hydrate scope, the active/read procedures listed below take the read scope
 * (organization-prefixed paths are matched by stripping `organizations.`), and every other Cloud
 * Agent procedure a client may call is a mutation and takes the write scope. The server enforces
 * the same split; a procedure outside these sets is refused there, never here.
 */
const CLOUD_AGENT_READ_PROCEDURES = {
  'activeSessions.list': true,
  'activeSessions.listInstances': true,
  'cliSessionsV2.get': true,
  'cliSessionsV2.getSessionMessages': true,
  'cliSessionsV2.getSessionMessagesPage': true,
  'cliSessionsV2.getWithRuntimeState': true,
  'cliSessionsV2.list': true,
  'cliSessionsV2.recentRepositories': true,
  'cliSessionsV2.search': true,
  'cloudAgentNext.getSession': true,
  'cloudAgentNext.getSessionMessages': true,
  'cloudAgentNext.getSessionMessagesPage': true,
  'cloudAgentNext.getWorktreeChanges': true,
  'cloudAgentNext.listGitHubRepositories': true,
  'cloudAgentNext.refreshWorktreeChanges': true,
} as const;

const MODEL_PREFERENCE_WRITE_PROCEDURES = {
  'modelPreferences.addFavorite': true,
  'modelPreferences.clearLastSelected': true,
  'modelPreferences.removeFavorite': true,
  'modelPreferences.setFavorites': true,
  'modelPreferences.setLastSelected': true,
} as const;

export function cloudAgentScopeFor(path: string): ExtensionUtsScope {
  // Both transcript pages may import stored history.
  // Their receivers ask for the Hydration scopes.
  // Personal hydration stays personal-only.
  // Organization hydration names its grant's organization.
  if (path === 'cloudAgentNext.getSessionMessagesPage') {
    return EXTENSION_UTS_SCOPES.cloudAgentHistoryHydrate;
  }
  if (path === 'organizations.cloudAgentNext.getSessionMessagesPage') {
    return EXTENSION_UTS_SCOPES.cloudAgentOrgHistoryHydrate;
  }
  return Object.hasOwn(CLOUD_AGENT_READ_PROCEDURES, path.replace(/^organizations\./, ''))
    ? EXTENSION_UTS_SCOPES.cloudAgentRead
    : EXTENSION_UTS_SCOPES.cloudAgentWrite;
}

/** The scope of one `/api/trpc` procedure the extension calls. */
export function trpcScopeFor(path: string): ExtensionUtsScope {
  if (path.startsWith('modelPreferences.')) {
    return Object.hasOwn(MODEL_PREFERENCE_WRITE_PROCEDURES, path)
      ? EXTENSION_UTS_SCOPES.modelPreferencesWrite
      : EXTENSION_UTS_SCOPES.modelPreferencesRead;
  }
  return cloudAgentScopeFor(path);
}
