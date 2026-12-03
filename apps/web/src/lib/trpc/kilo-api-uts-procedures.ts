import type { TRPCError } from '@trpc/server';
import {
  KILO_API_MCP_CALL_SCOPE,
  KILO_API_MCP_READ_SCOPE,
  KILO_CLI_CLIENT_ID,
  mcpInvokeProcedureV1,
  mcpInvokeTenantMatches,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import type { ControlPlaneRequestInfo } from '@kilocode/web-shared/lib/trpc/control-plane-budget';
import {
  AuthContextError,
  KILO_API_UTS_REFUSAL_HEADERS,
  KiloApiUtsRefusal,
} from '@kilocode/web-shared/lib/trpc/transport';
import {
  KILO_API_UTS_MIXED_SCOPES,
  KILO_API_UTS_SCOPES,
  type KiloApiUtsPolicy,
  type KiloApiUtsScope,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';

/**
 * The `/api/trpc` procedures that accept a UTS token, each with the one scope it needs. First-party
 * scopes are for ordinary self-scoped procedures whose scope is already registered: never an admin,
 * step-up, test, debug, Cloud Agent, KiloClaw, credential, session, cross-resource or
 * cost-incurring procedure — except the Cloud Agent and session reads that appear only where the
 * registry entry itself admits the mobile client, and those routes stay personal. The delegated
 * Kilo MCP read scope covers only the two global model queries its consent names; the
 * exchange-only call scope is the target-bound invoke below, never a listed path. Every other
 * procedure takes the legacy bearer only.
 */
export const KILO_API_UTS_PROCEDURE_SCOPES: Readonly<Record<string, KiloApiUtsScope>> = {
  'user.getMe': KILO_API_UTS_SCOPES.profileRead,
  'user.getBalance': KILO_API_UTS_SCOPES.profileRead,
  'organizations.list': KILO_API_UTS_SCOPES.organizationsRead,
  'user.lookupDeliveryRegistrations': KILO_API_UTS_SCOPES.deliveryManage,
  'user.registerActivityToken': KILO_API_UTS_SCOPES.deliveryManage,
  'user.unregisterActivityToken': KILO_API_UTS_SCOPES.deliveryManage,
  'user.getMyPushTokens': KILO_API_UTS_SCOPES.deliveryManage,
  'user.registerPushToken': KILO_API_UTS_SCOPES.deliveryManage,
  'user.unregisterPushToken': KILO_API_UTS_SCOPES.deliveryManage,
  'feedback.submit': KILO_API_UTS_SCOPES.feedbackWrite,
  'models.preferred': KILO_API_MCP_READ_SCOPE,
  'models.providerNames': KILO_API_MCP_READ_SCOPE,
  // The mobile app's personal Cloud Agent history. Every route reads only the caller's own
  // personal (non-organization) sessions; organization transcript routes stay unlisted.
  'activeSessions.list': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'activeSessions.listInstances': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cliSessionsV2.list': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cliSessionsV2.search': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cliSessionsV2.get': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cliSessionsV2.getWithRuntimeState': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cliSessionsV2.getSessionMessagesPage': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cloudAgentNext.getSession': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cloudAgentNext.getSessionMessagesPage': KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate,
  'modelPreferences.get': KILO_API_UTS_SCOPES.modelPreferencesRead,
  'modelPreferences.setLastSelected': KILO_API_UTS_SCOPES.modelPreferencesWrite,
  'modelPreferences.clearLastSelected': KILO_API_UTS_SCOPES.modelPreferencesWrite,
  'modelPreferences.addFavorite': KILO_API_UTS_SCOPES.modelPreferencesWrite,
  'modelPreferences.removeFavorite': KILO_API_UTS_SCOPES.modelPreferencesWrite,
  'modelPreferences.setFavorites': KILO_API_UTS_SCOPES.modelPreferencesWrite,
};

/**
 * The scopes whose tRPC receiver admits only the registry's clients. Other procedures keep
 * their historical client behavior; the shared verifier does not enforce a registry client list.
 */
const KILO_API_UTS_CLIENT_ENFORCED_SCOPES: ReadonlySet<KiloApiUtsScope> = new Set([
  KILO_API_UTS_SCOPES.modelPreferencesRead,
  KILO_API_UTS_SCOPES.modelPreferencesWrite,
  KILO_API_UTS_SCOPES.deliveryManage,
  KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate,
]);

export function hostedRepositoryUtsPolicy(
  method: string,
  info: ControlPlaneRequestInfo
): KiloApiUtsPolicy | undefined {
  const call = info.calls?.[0];
  if (
    method === 'GET' &&
    info.type === 'query' &&
    info.calls?.length === 1 &&
    (call?.path === 'cloudAgentNext.listGitHubRepositories' ||
      call?.path === 'organizations.cloudAgentNext.listGitHubRepositories') &&
    info.url?.pathname === `/api/trpc/${call.path}` &&
    !info.url.searchParams.has('batch')
  ) {
    return {
      scope: KILO_API_UTS_SCOPES.hostedRepositoriesRead,
      requiresSession: true,
      allowedClients: [KILO_CLI_CLIENT_ID],
    };
  }
  return undefined;
}

function invokePolicy(info: ControlPlaneRequestInfo | undefined): KiloApiUtsPolicy | undefined {
  if (
    info === undefined ||
    info.calls?.length !== 1 ||
    info.isBatchCall ||
    (info.methodOverride !== undefined && info.methodOverride !== null)
  ) {
    return undefined;
  }
  const call = info.calls[0];
  if (call === undefined) return undefined;
  const procedure = mcpInvokeProcedureV1(call.path);
  if (
    procedure === undefined ||
    info.type !== procedure.kind ||
    info.method !== (procedure.kind === 'query' ? 'GET' : 'POST')
  ) {
    return undefined;
  }
  const { tenant } = procedure;
  return {
    scope: KILO_API_MCP_CALL_SCOPE,
    target: call.path,
    requiresSession: true,
    acceptsOrganization: async signedOrg => {
      if (tenant === 'global' || tenant === 'personal') {
        return mcpInvokeTenantMatches(tenant, signedOrg, undefined);
      }
      return (
        call.getRawInput !== undefined &&
        mcpInvokeTenantMatches(tenant, signedOrg, await call.getRawInput())
      );
    },
  };
}

/**
 * The UTS policy of one `/api/trpc` request, from its parsed procedure paths. A request with no
 * listed procedure and no invokable single call is not opted in and keeps the legacy bearer only,
 * whatever the mode. A request whose procedures all share one scope accepts a token for that
 * scope. Any other request needs more than one scope: a UTS token gets 403, and a legacy bearer
 * follows the mode as on every opted-in request (`KILO_API_UTS_MIXED_SCOPES`). Only a query takes
 * the delegated MCP read scope, and only with a live session; only one exact non-batched call
 * takes the target-bound MCP call scope. A delegated MCP read token on a request with no listed
 * procedure is verified and then refused with 403 (`presentedScope` is its unverified scope).
 */
export function kiloApiUtsProcedurePolicy(
  info: ControlPlaneRequestInfo | undefined,
  presentedScope: string | null = null
): KiloApiUtsPolicy | undefined {
  if (presentedScope === KILO_API_MCP_CALL_SCOPE) return invokePolicy(info);

  let scope: KiloApiUtsScope | undefined;
  let unlisted = false;
  for (const { path } of info?.calls ?? []) {
    let next = Object.hasOwn(KILO_API_UTS_PROCEDURE_SCOPES, path)
      ? KILO_API_UTS_PROCEDURE_SCOPES[path]
      : undefined;
    if (next === KILO_API_MCP_READ_SCOPE && info?.type !== 'query') next = undefined;
    if (next === undefined) {
      if (scope !== undefined) return KILO_API_UTS_MIXED_SCOPES;
      unlisted = true;
      continue;
    }
    if (unlisted || (scope !== undefined && scope !== next)) return KILO_API_UTS_MIXED_SCOPES;
    scope = next;
  }
  if (scope === undefined) {
    return presentedScope === KILO_API_MCP_READ_SCOPE
      ? { scope: KILO_API_MCP_READ_SCOPE, requiresSession: true, refuseVerified: true }
      : undefined;
  }
  if (scope === KILO_API_MCP_READ_SCOPE) return { scope, requiresSession: true };
  const allowedClients = KILO_API_UTS_CLIENT_ENFORCED_SCOPES.has(scope)
    ? utsScopeEntry(scope)?.allowedClients
    : undefined;
  return {
    scope,
    ...(allowedClients !== undefined && { allowedClients }),
    ...(scope === KILO_API_UTS_SCOPES.deliveryManage && { requiresSession: true }),
  };
}

/**
 * `responseMeta` for `/api/trpc`, from the error context creation threw for this request (the
 * JSONL adapter calls `responseMeta` with `errors: []` even then). A UTS gate refusal sets the
 * gate's status and its challenge, `Retry-After` and `no-store` headers; an anonymous request to
 * an opted-in UTS route keeps its 401 and adds the discovery challenge. Null otherwise.
 */
export function kiloApiUtsResponseMeta(
  contextError: TRPCError | null
): { status?: number; headers: Record<string, string> } | null {
  const cause = contextError?.cause;
  if (cause instanceof AuthContextError && cause.challenge !== undefined) {
    // The JSONL adapter builds its head response from `errors: []`, so name the status here too:
    // an anonymous opted-in request stays a 401 that carries the discovery challenge.
    return {
      status: 401,
      headers: { 'www-authenticate': cause.challenge, 'cache-control': 'no-store' },
    };
  }
  if (!(cause instanceof KiloApiUtsRefusal)) return null;
  const headers: Record<string, string> = {};
  for (const name of KILO_API_UTS_REFUSAL_HEADERS) {
    const value = cause.response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return { status: cause.response.status, headers };
}
