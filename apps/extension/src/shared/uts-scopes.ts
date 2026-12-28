import {
  KILO_API_PROFILE_READ_SCOPE,
  KILO_API_UTS_SCOPES,
  KILO_EXTENSION_ORG_AGENT_SCOPES,
  KILO_GATEWAY_INFERENCE_SCOPE,
} from '@kilocode/uts-contracts';

/*
 * Every UTS scope a released extension holds. One authorization requests all of them; the token
 * endpoint mints one access token per scope, and each call site asks for the scope its receiver
 * checks. `KILO_API_PROFILE_READ_SCOPE` and `KILO_GATEWAY_INFERENCE_SCOPE` come from the shared
 * contract; the rest are registered for `kilo-extension` in the UTS scope registry.
 */
export const EXTENSION_UTS_SCOPES = {
  cloudAgentHistoryHydrate: KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate,
  cloudAgentOrgHistoryHydrate: KILO_API_UTS_SCOPES.cloudAgentOrgSessionHistoryHydrate,
  cloudAgentRead: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  cloudAgentWrite: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  exaSearch: KILO_API_UTS_SCOPES.exaSearch,
  gatewayInference: KILO_GATEWAY_INFERENCE_SCOPE,
  modelPreferencesRead: KILO_API_UTS_SCOPES.modelPreferencesRead,
  modelPreferencesWrite: KILO_API_UTS_SCOPES.modelPreferencesWrite,
  organizationsRead: KILO_API_UTS_SCOPES.organizationsRead,
  profileRead: KILO_API_PROFILE_READ_SCOPE,
} as const;

export type ExtensionUtsScope = (typeof EXTENSION_UTS_SCOPES)[keyof typeof EXTENSION_UTS_SCOPES];

/**
 * The exact scopes one selected organization's grant carries. An org-bound authorization
 * asks for these and only these, so the token names one organization and cannot act personally.
 */
export const EXTENSION_ORG_AGENT_SCOPES = KILO_EXTENSION_ORG_AGENT_SCOPES;

/** The scopes one extension authorization asks for, in a stable order. */
export const EXTENSION_UTS_SCOPE_LIST: readonly ExtensionUtsScope[] =
  Object.values(EXTENSION_UTS_SCOPES).toSorted();

const scopeSet: ReadonlySet<string> = new Set(EXTENSION_UTS_SCOPE_LIST);

export function isExtensionUtsScope(value: string): value is ExtensionUtsScope {
  return scopeSet.has(value);
}
