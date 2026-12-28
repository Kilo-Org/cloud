import type { AnyTRPCProcedure, TRPCError } from '@trpc/server';
import { z } from 'zod';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import {
  KILO_API_MCP_CALL_SCOPE,
  KILO_API_MCP_READ_SCOPE,
  KILO_API_UTS_SCOPES,
  KILO_CLI_CLIENT_ID,
  ORG_PENDING_INTERACTIONS_PROCEDURE,
  isGuardedMcpTarget,
  isMcpDelegatedReadPath,
  isMcpPostQuery,
  mcpInvokeTenantForTarget,
  mcpInvokeTenantMatches,
  utsScopeEntry,
  type McpInvokeTenant,
} from '@kilocode/uts-contracts';
import { PRIVILEGED_GUARD_TIER } from '@kilocode/web-shared/lib/admin/privileged-inventory';
import type { ControlPlaneRequestInfo } from '@kilocode/web-shared/lib/trpc/control-plane-budget';
import type { TRPCMeta } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import {
  AuthContextError,
  KILO_API_UTS_REFUSAL_HEADERS,
  KiloApiUtsRefusal,
} from '@kilocode/web-shared/lib/trpc/transport';
import {
  KILO_API_UTS_MIXED_SCOPES,
  type KiloApiUtsPolicy,
  type KiloApiUtsScope,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { presentedUtsScope } from '@kilocode/web-shared/lib/user/kilo-api-bearer-family';
import { isDenylistedPath } from './mcp-catalog-policy';
import { utsSignedOrganizationId } from './uts-signed-organization';

type RouterProcedure = AnyTRPCProcedure & {
  _def: { inputs: readonly unknown[]; middlewares: readonly object[] };
};

// At runtime tRPC flattens procedures by dotted path, but its type describes the nested record.
const procedures = rootRouter._def.procedures as typeof rootRouter._def.procedures &
  Readonly<Partial<Record<string, RouterProcedure>>>;

function procedureMeta(path: string): TRPCMeta | undefined {
  return Object.hasOwn(procedures, path)
    ? (procedures[path]?._def.meta as TRPCMeta | undefined)
    : undefined;
}

const mcpTenants = new Map<string, McpInvokeTenant>();

function mcpTenant(path: string, inputs: readonly unknown[]): McpInvokeTenant {
  const cached = mcpTenants.get(path);
  if (cached !== undefined) return cached;
  const tenant = mcpInvokeTenantForTarget(
    path,
    inputs.map(input =>
      input instanceof z.ZodType
        ? z.toJSONSchema(input, { io: 'input', unrepresentable: 'any' })
        : null
    )
  );
  mcpTenants.set(path, tenant);
  return tenant;
}

/** The primary scope of each procedure that opts in to the UTS bearer transport. */
export const KILO_API_UTS_PROCEDURE_SCOPES: Readonly<Partial<Record<string, KiloApiUtsScope>>> =
  Object.fromEntries(
    Object.keys(procedures).flatMap(path => {
      const scope = procedureMeta(path)?.uts;
      return scope === undefined ? [] : [[path, scope]];
    })
  );

/**
 * The organization pending-interactions read declares a scope, so the router-derived
 * `KILO_API_UTS_PROCEDURE_SCOPES` table lists it, but `kiloApiUtsProcedurePolicy` skips this path
 * during that lookup. Only the dedicated policy in `org-pending-interactions-policy.ts` admits
 * the two organization pending-interactions token scopes, and it has no feature switch of its
 * own. The MCP issuer switch gates those MCP scopes at issuance, while the mobile scope is issued
 * unconditionally and only its liveness route is gated, so a gated mobile request is admitted and
 * then fails closed with 503 instead of taking the legacy path it took before the procedure
 * declared a scope. The procedure is also a published, non-guarded MCP target, so `invokePolicy`
 * separately admits a target-bound `kilo-api:mcp.call` token for it, which a
 * `kilo-mcp:catalog.invoke` caller can forward; the pending-interactions switches do not gate that
 * call scope.
 */
export { ORG_PENDING_INTERACTIONS_PROCEDURE };

/**
 * The target-bound MCP call policy of one exact non-batched call whose presented token names the
 * exchange-only call scope. Null for any other request shape.
 */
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
  if (
    call?.getRawInput === undefined ||
    isGuardedMcpTarget(call.path) ||
    isDenylistedPath(call.path) ||
    procedureMeta(call.path)?.mcpExcluded === true ||
    !Object.hasOwn(procedures, call.path)
  ) {
    return undefined;
  }
  const { path, getRawInput } = call;
  const definition = procedures[path]?._def;
  if (
    definition === undefined ||
    definition.middlewares.some(middleware => PRIVILEGED_GUARD_TIER in middleware)
  ) {
    return undefined;
  }
  const { type } = definition;
  // The fetch adapter accepts POST queries. MCP uses that transport only for these two paths.
  const methodMatches =
    type === 'query'
      ? info.method === 'GET' || (info.method === 'POST' && isMcpPostQuery(path))
      : info.method === 'POST';
  if ((type !== 'query' && type !== 'mutation') || info.type !== type || !methodMatches) {
    return undefined;
  }
  return {
    scope: KILO_API_MCP_CALL_SCOPE,
    target: path,
    requiresSession: true,
    acceptsOrganization: async signedOrg => {
      const tenant: McpInvokeTenant =
        signedOrg === null ? { kind: 'personal' } : mcpTenant(path, definition.inputs);
      return mcpInvokeTenantMatches(signedOrg, await getRawInput(), tenant);
    },
  };
}

/** Whether every call of this request is a target-bound organization procedure. */
function kiloApiUtsProcedureIsTargetBound(info: ControlPlaneRequestInfo | undefined): boolean {
  const calls = info?.calls ?? [];
  return (
    calls.length > 0 &&
    calls.every(({ path }) => procedureMeta(path)?.utsOrganizationBound === true)
  );
}

/**
 * The UTS policy of one `/api/trpc` request, from its parsed procedure paths. A request with no
 * listed procedure is not opted in and keeps the legacy bearer only, whatever the mode. A request
 * whose procedures all share one scope accepts a token for that scope. Any other request needs
 * more than one scope: a UTS token gets 403, and a legacy bearer follows the mode as on every
 * opted-in request (`KILO_API_UTS_MIXED_SCOPES`). Only a query takes the delegated MCP read scope,
 * and only with a live session. A delegated MCP read token on a request with no listed procedure
 * is verified and then refused with 403 (`presentedScope` is its unverified scope). One exact
 * non-batched non-guarded catalog call can take the target-bound MCP call scope.
 */
export function kiloApiUtsProcedurePolicy(
  info: ControlPlaneRequestInfo | undefined,
  presentedScope: string | null = null,
  signedOrganizationId?: string
): KiloApiUtsPolicy | undefined {
  if (presentedScope === KILO_API_MCP_CALL_SCOPE) return invokePolicy(info);

  let scope: KiloApiUtsScope | undefined;
  let unlisted = false;
  for (const { path } of info?.calls ?? []) {
    let next =
      path !== ORG_PENDING_INTERACTIONS_PROCEDURE &&
      Object.hasOwn(KILO_API_UTS_PROCEDURE_SCOPES, path)
        ? KILO_API_UTS_PROCEDURE_SCOPES[path]
        : undefined;
    if (next !== undefined) {
      const alternate = procedureMeta(path)?.utsAlternate;
      if (alternate !== undefined && alternate === presentedScope) next = alternate;
    }
    if (isMcpDelegatedReadPath(path)) {
      if (
        info?.type === 'query' &&
        (next === undefined || presentedScope === KILO_API_MCP_READ_SCOPE)
      ) {
        next = KILO_API_MCP_READ_SCOPE;
      } else if (info?.type !== 'query' && presentedScope === KILO_API_MCP_READ_SCOPE) {
        next = undefined;
      }
    }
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
    // A presented read grant on a request with no listed procedure is verified against the read
    // scope and then refused, so it gets an insufficient-scope answer, not a legacy challenge.
    return presentedScope === KILO_API_MCP_READ_SCOPE
      ? { scope: KILO_API_MCP_READ_SCOPE, requiresSession: true, refuseVerified: true }
      : undefined;
  }
  if (scope === KILO_API_MCP_READ_SCOPE) return { scope, requiresSession: true };
  // A signed organization selects only a target-bound organization procedure, whose own
  // middleware compares the input target with it before any membership check. Every other
  // procedure is personal: a signed-organization token is refused there, and a personal grant
  // reaches an organization procedure without the claim, where the membership check applies.
  const entry = utsScopeEntry(scope);
  if (entry === null) return undefined;
  // The CLI keeps organizations.write only so its stored grants refresh: the Web procedures that
  // declare it are mobile and web organization management, which the CLI never calls through a
  // Web tRPC route. Its guardrail report is the REST route's own scope.
  let allowedClients =
    scope === KILO_API_UTS_SCOPES.organizationsWrite
      ? entry.allowedClients.filter(client => client !== KILO_CLI_CLIENT_ID)
      : entry.allowedClients;
  // A procedure can narrow its scope's clients (`utsClients`): every call in the request
  // must admit the token's client, so a mixed batch takes the intersection and a client
  // any one procedure refuses is refused for the whole request, before any handler runs.
  for (const { path } of info?.calls ?? []) {
    const clients = procedureMeta(path)?.utsClients;
    if (clients !== undefined) {
      allowedClients = allowedClients.filter(client => clients.includes(client));
    }
  }
  return {
    scope,
    allowedClients,
    ...(entry.requiresSession && { requiresSession: true }),
    ...(signedOrganizationId !== undefined &&
      !entry.accountOnly &&
      kiloApiUtsProcedureIsTargetBound(info) && {
        organizationId: signedOrganizationId,
      }),
  };
}

export async function kiloApiUtsRequestPolicy(
  info: ControlPlaneRequestInfo | undefined,
  authorization: string | null
) {
  const token = extractBearerToken(authorization);
  const presentedScope = token === null ? null : presentedUtsScope(token);
  return kiloApiUtsProcedurePolicy(
    info,
    presentedScope,
    token !== null && kiloApiUtsProcedureIsTargetBound(info)
      ? await utsSignedOrganizationId(authorization)
      : undefined
  );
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
