import { EXTENSION_UTS_SCOPES } from './uts-scopes';
import type { ExtensionUtsScope } from './uts-scopes';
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
  readonly tokenFor: (scope: ExtensionUtsScope) => Promise<string>;
}

/**
 * The UTS credential of one confirmed grant. The grant id is part of the cache identity, so a
 * sign-in as another account can never reuse the previous account's caches, and a token request
 * made by a stale caller is refused instead of answering with the current account's bearer.
 */
export const utsCredential = (
  target: UtsTarget,
  account: UtsAccount,
  signal?: AbortSignal
): AccountCredential => ({
  apiBaseUrl: target.resource,
  identity: `uts:${account.grantId}`,
  tokenFor: scope =>
    utsAccessToken(target, scope, {
      account,
      signal: signal ?? new AbortController().signal,
    }),
});

/*
 * The scope a tRPC Cloud Agent procedure needs. Read procedures are listed; every other Cloud
 * Agent procedure a client may call is a mutation and takes the write scope. The server enforces
 * the same split; a procedure outside both lists is refused there, never here.
 */
const CLOUD_AGENT_READ_PROCEDURES = {
  'activeSessions.list': true,
  'activeSessions.listInstances': true,
  'cliSessionsV2.get': true,
  'cliSessionsV2.getSessionMessages': true,
  'cliSessionsV2.getSessionMessagesPage': true,
  'cliSessionsV2.getWithRuntimeState': true,
  'cliSessionsV2.list': true,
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
  // The personal transcript page may import stored history, so its receiver asks for the
  // hydration scope; the organization transcript page is a passive member read.
  if (path === 'cloudAgentNext.getSessionMessagesPage') {
    return EXTENSION_UTS_SCOPES.cloudAgentHistoryHydrate;
  }
  return Object.hasOwn(CLOUD_AGENT_READ_PROCEDURES, path.replace(/^organizations\./, ''))
    ? EXTENSION_UTS_SCOPES.cloudAgentRead
    : EXTENSION_UTS_SCOPES.cloudAgentWrite;
}

/** The scope of one `/api/trpc` procedure the extension calls. */
export function trpcScopeFor(path: string): ExtensionUtsScope {
  if (path.startsWith('modelPreferences.')) {
    return Object.hasOwn(MODEL_PREFERENCE_WRITE_PROCEDURES, path)
      ? 'kilo-api:model-preferences.write'
      : 'kilo-api:model-preferences.read';
  }
  return cloudAgentScopeFor(path);
}
