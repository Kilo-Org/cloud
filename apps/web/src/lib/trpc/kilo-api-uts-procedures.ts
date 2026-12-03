import type { TRPCError } from '@trpc/server';
import { KILO_CLI_CLIENT_ID, utsScopeEntry } from '@kilocode/uts-contracts';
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
 * The `/api/trpc` procedures that accept a first-party UTS token, each with the one scope it
 * needs. Only ordinary self-scoped procedures whose scope is already registered belong here: never
 * an admin, step-up, test, debug, Cloud Agent, KiloClaw, credential, session, cross-resource or
 * cost-incurring procedure. Every other procedure takes the legacy bearer only.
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

  'activeSessions.list': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'activeSessions.listInstances': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cliSessionsV2.list': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cliSessionsV2.search': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cliSessionsV2.get': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cliSessionsV2.getWithRuntimeState': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cliSessionsV2.getSessionMessages': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cliSessionsV2.getSessionMessagesPage': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cloudAgentNext.getSession': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'cloudAgentNext.getSessionMessagesPage': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'organizations.cloudAgentNext.getSession': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,

  'activeSessions.createWebTicket': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.initiateFromPreparedSession': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.sendMessage': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.answerQuestion': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.answerPermission': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.interruptSession': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.rejectQuestion': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.initiateFromPreparedSession':
    KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.sendMessage': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.answerQuestion': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.answerPermission': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.interruptSession': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.rejectQuestion': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'modelPreferences.get': KILO_API_UTS_SCOPES.modelPreferencesRead,
  'modelPreferences.setLastSelected': KILO_API_UTS_SCOPES.modelPreferencesWrite,
  'modelPreferences.clearLastSelected': KILO_API_UTS_SCOPES.modelPreferencesWrite,
  'modelPreferences.addFavorite': KILO_API_UTS_SCOPES.modelPreferencesWrite,
  'modelPreferences.removeFavorite': KILO_API_UTS_SCOPES.modelPreferencesWrite,
  'modelPreferences.setFavorites': KILO_API_UTS_SCOPES.modelPreferencesWrite,
};

/**
 * The scopes whose tRPC receiver also admits only the registry's clients. The Chat procedures are
 * the extension's own; every other listed procedure keeps its historical client behavior, and the
 * shared verifier never enforces a registry client list.
 */
const KILO_API_UTS_CLIENT_ENFORCED_SCOPES: ReadonlySet<KiloApiUtsScope> = new Set([
  KILO_API_UTS_SCOPES.modelPreferencesRead,
  KILO_API_UTS_SCOPES.modelPreferencesWrite,
  KILO_API_UTS_SCOPES.deliveryManage,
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

/**
 * The UTS policy of one `/api/trpc` request, from its parsed procedure paths. A request with no
 * listed procedure is not opted in and keeps the legacy bearer only, whatever the mode. A request
 * whose procedures all share one scope accepts a token for that scope. Any other request needs
 * more than one scope: a UTS token gets 403, and a legacy bearer follows the mode as on every
 * opted-in request (`KILO_API_UTS_MIXED_SCOPES`). No procedure accepts a delegated token.
 */
export function kiloApiUtsProcedurePolicy(
  info: ControlPlaneRequestInfo | undefined
): KiloApiUtsPolicy | undefined {
  let scope: KiloApiUtsScope | undefined;
  let unlisted = false;
  for (const { path } of info?.calls ?? []) {
    if (!Object.hasOwn(KILO_API_UTS_PROCEDURE_SCOPES, path)) {
      if (scope !== undefined) return KILO_API_UTS_MIXED_SCOPES;
      unlisted = true;
      continue;
    }
    const next = KILO_API_UTS_PROCEDURE_SCOPES[path];
    if (unlisted || (scope !== undefined && scope !== next)) return KILO_API_UTS_MIXED_SCOPES;
    scope = next;
  }
  if (scope === undefined) return undefined;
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
