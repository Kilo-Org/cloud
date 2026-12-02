import type { TRPCError } from '@trpc/server';
import { z } from 'zod';
import {
  KILO_API_MCP_CALL_SCOPE,
  KILO_API_MCP_READ_SCOPE,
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
import { isInvokableProcedurePath } from '@/lib/trpc/mcp-catalog-policy';
import { rootRouter } from '@/routers/root-router';

/**
 * The exact `/api/trpc` procedures that take UTS tokens. First-party scopes are for ordinary
 * self-scoped procedures. The exchange-only read scope is for the two global model reads; the
 * exchange-only call scope is the target-bound invoke below, never a listed path.
 */
export const KILO_API_UTS_PROCEDURE_SCOPES: Readonly<Record<string, KiloApiUtsScope>> = {
  'user.getMe': KILO_API_UTS_SCOPES.profileRead,
  'user.getBalance': KILO_API_UTS_SCOPES.profileRead,
  'organizations.list': KILO_API_UTS_SCOPES.organizationsRead,
  'feedback.submit': KILO_API_UTS_SCOPES.feedbackWrite,
  'models.preferred': KILO_API_MCP_READ_SCOPE,
  'models.providerNames': KILO_API_MCP_READ_SCOPE,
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
]);

type ProcedureKind = 'query' | 'mutation';
type ProcedureEntries = Record<string, { _def?: { type?: unknown } }>;

/** The authoritative kind of every router leaf, read once from the live router. */
function routerProcedureKinds(router: { _def?: unknown }): ReadonlyMap<string, ProcedureKind> {
  const kinds = new Map<string, ProcedureKind>();
  const procedures = (router._def as { procedures?: ProcedureEntries } | undefined)?.procedures;
  if (procedures === undefined) return kinds;
  for (const [path, entry] of Object.entries(procedures)) {
    const type = entry?._def?.type;
    if (type === 'query' || type === 'mutation') kinds.set(path, type);
  }
  return kinds;
}

export const KILO_API_INVOKE_PROCEDURES = routerProcedureKinds(rootRouter);

/**
 * The `scope` an unverified UTS access token names, or null for any other bearer (a legacy token,
 * a PAT, or a malformed value). It only selects which scope the request is checked against; the
 * verifier re-checks every claim against the signature.
 */
export function presentedUtsScope(authorization: string | null): string | null {
  const token = /^Bearer (\S+)$/i.exec(authorization ?? '')?.[1];
  if (token === undefined) return null;
  const segments = token.split('.');
  if (segments.length !== 3 || segments[0] === undefined || segments[1] === undefined) return null;
  try {
    const header: unknown = JSON.parse(Buffer.from(segments[0], 'base64url').toString('utf8'));
    if (
      typeof header !== 'object' ||
      header === null ||
      !('alg' in header) ||
      header.alg !== 'EdDSA' ||
      !('typ' in header) ||
      header.typ !== 'at+jwt'
    ) {
      return null;
    }
    const payload: unknown = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8'));
    return typeof payload === 'object' && payload !== null && 'scope' in payload
      ? typeof payload.scope === 'string'
        ? payload.scope
        : null
      : null;
  } catch {
    return null;
  }
}

const OrganizationInputSchema = z.object({
  organizationId: z.string().min(1).optional(),
  orgId: z.string().min(1).optional(),
});

/** The organization a procedure's own input names, when it carries the conventional key. */
function inputOrganizationId(input: unknown): string | undefined {
  const parsed = OrganizationInputSchema.safeParse(input);
  return parsed.success ? (parsed.data.organizationId ?? parsed.data.orgId) : undefined;
}

/**
 * The one target an invoke token may name for this request, or null. The request must be one
 * unbatched call (a one-entry batch is still a batch), carry no method override, use the raw HTTP
 * method its kind requires, and name a router leaf whose kind is the request's own. The receiver
 * then matches the token's signed `target` against it.
 */
function invokeTarget(
  info: ControlPlaneRequestInfo,
  path: string,
  procedures: ReadonlyMap<string, ProcedureKind>
): string | null {
  if (info.isBatchCall === true) return null;
  if (info.methodOverride !== undefined && info.methodOverride !== null) return null;
  const kind = info.type;
  if (kind !== 'query' && kind !== 'mutation') return null;
  if (procedures.get(path) !== kind) return null;
  if (info.method !== undefined && info.method !== (kind === 'query' ? 'GET' : 'POST')) return null;
  if (!isInvokableProcedurePath(path)) return null;
  return path;
}

/**
 * The UTS policy of one `/api/trpc` request. A request with no listed procedure and no invokable
 * single call is not opted in and keeps the legacy bearer only, whatever the mode. A request whose
 * procedures all share one scope accepts a token for that scope. Any other request needs more than
 * one scope: a UTS token gets 403, and a legacy bearer follows the mode as on every opted-in
 * request (`KILO_API_UTS_MIXED_SCOPES`). Only a query takes the MCP read scope, and only one exact
 * non-batched call takes the target-bound MCP call scope.
 */
export function kiloApiUtsProcedurePolicy(
  info: ControlPlaneRequestInfo | undefined,
  procedures: ReadonlyMap<string, ProcedureKind> = KILO_API_INVOKE_PROCEDURES,
  presentedScope: string | null | undefined = undefined
): KiloApiUtsPolicy | undefined {
  const calls = info?.calls ?? [];
  // A legacy bearer keeps the pre-invoke table exactly; only a UTS bearer can opt a request in
  // to the target-bound call scope.
  const uts = presentedScope !== null;
  const preferInvoke = presentedScope === KILO_API_MCP_CALL_SCOPE;
  const singleInvokeTarget =
    uts && info !== undefined && calls.length === 1 && calls[0] !== undefined
      ? invokeTarget(info, calls[0].path, procedures)
      : null;

  let scope: KiloApiUtsScope | undefined;
  let unlisted = false;
  for (const { path } of calls) {
    let next = Object.hasOwn(KILO_API_UTS_PROCEDURE_SCOPES, path)
      ? KILO_API_UTS_PROCEDURE_SCOPES[path]
      : undefined;
    if (next === KILO_API_MCP_READ_SCOPE && info?.type !== 'query') next = undefined;
    if (
      singleInvokeTarget !== null &&
      path === singleInvokeTarget &&
      (next === undefined || preferInvoke)
    ) {
      next = KILO_API_MCP_CALL_SCOPE;
    }
    if (next === undefined) {
      if (scope !== undefined) return KILO_API_UTS_MIXED_SCOPES;
      unlisted = true;
      continue;
    }
    if (unlisted || (scope !== undefined && scope !== next)) return KILO_API_UTS_MIXED_SCOPES;
    scope = next;
  }
  if (scope === undefined) return undefined;
  if (scope === KILO_API_MCP_CALL_SCOPE) {
    const requestOrganizationId =
      calls.length === 1 && calls[0] !== undefined ? inputOrganizationId(calls[0].input) : undefined;
    return {
      scope,
      target: singleInvokeTarget ?? '',
      requiresSession: true,
      ...(requestOrganizationId !== undefined && { requestOrganizationId }),
    };
  }
  if (scope === KILO_API_MCP_READ_SCOPE) return { scope, requiresSession: true };
  const allowedClients = KILO_API_UTS_CLIENT_ENFORCED_SCOPES.has(scope)
    ? utsScopeEntry(scope)?.allowedClients
    : undefined;
  return { scope, ...(allowedClients !== undefined && { allowedClients }) };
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
