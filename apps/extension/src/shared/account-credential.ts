import type { StoredAuth } from './auth';
import type { ExtensionUtsScope } from './uts-scopes';
import { utsAccessToken } from './uts-session';
import type { UtsTarget } from './uts-target';

/**
 * What the shipped panel needs from its account: a stable identity for cache keys and a way to
 * get the access token one receiver checks. A released build supplies the UTS credential; a
 * local build that keeps the legacy device-code sign-in supplies that one.
 */
export interface AccountCredential {
  /** Stable for the life of the account, so rotating access tokens never re-key a cache. */
  readonly identity: string;
  readonly tokenFor: (scope: ExtensionUtsScope) => Promise<string>;
}

export const legacyCredential = (auth: StoredAuth): AccountCredential => ({
  identity: auth.token,
  tokenFor: () => Promise.resolve(auth.token),
});

// eslint-disable-next-line max-params -- the target, account and abort signal are separate boundary inputs
export const utsCredential = (
  target: UtsTarget,
  subject: string,
  signal?: AbortSignal
): AccountCredential => ({
  identity: `uts:${subject}`,
  tokenFor: scope => utsAccessToken(target, scope, signal ?? new AbortController().signal),
});

/*
 * The scope a tRPC Cloud Agent procedure needs. Read procedures are listed; every other Cloud
 * Agent procedure a client may call is a mutation and takes the write scope. The server enforces
 * the same split; a procedure outside both lists is refused there, never here.
 */
const CLOUD_AGENT_READ_PROCEDURES: Readonly<Record<string, true>> = {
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
  'cloudAgentNext.refreshWorktreeChanges': true,
};

const MODEL_PREFERENCE_WRITE_PROCEDURES: Readonly<Record<string, true>> = {
  'modelPreferences.addFavorite': true,
  'modelPreferences.clearLastSelected': true,
  'modelPreferences.removeFavorite': true,
  'modelPreferences.setFavorites': true,
  'modelPreferences.setLastSelected': true,
};

export function cloudAgentScopeFor(path: string): ExtensionUtsScope {
  return CLOUD_AGENT_READ_PROCEDURES[path.replace(/^organizations\./, '')] === true
    ? 'kilo-api:cloud-agent.sessions.read'
    : 'kilo-api:cloud-agent.sessions.write';
}

/** The scope of one `/api/trpc` procedure the extension calls. */
export function trpcScopeFor(path: string): ExtensionUtsScope {
  if (path.startsWith('modelPreferences.')) {
    return MODEL_PREFERENCE_WRITE_PROCEDURES[path] === true
      ? 'kilo-api:model-preferences.write'
      : 'kilo-api:model-preferences.read';
  }
  return cloudAgentScopeFor(path);
}
