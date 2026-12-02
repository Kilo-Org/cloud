import type { TRPCError } from '@trpc/server';
import { decodeJwt } from 'jose';
import * as z from 'zod';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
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
 * an admin, step-up, test, debug, KiloClaw, credential, cross-resource or cost-incurring
 * procedure. Every other procedure takes the legacy bearer only.
 *
 * The Cloud Agent session procedures are the extension's and mobile's own account's reads and
 * writes. A `refreshWorktreeChanges` captures and replaces the stored snapshot, so it needs the
 * write scope; everything else maps by the method shape below.
 */
export const KILO_API_UTS_PROCEDURE_SCOPES: Readonly<Record<string, KiloApiUtsScope>> = {
  'user.getMe': KILO_API_UTS_SCOPES.profileRead,
  'user.getBalance': KILO_API_UTS_SCOPES.profileRead,
  'organizations.list': KILO_API_UTS_SCOPES.organizationsRead,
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
  'cloudAgentNext.getWorktreeChanges': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'organizations.cloudAgentNext.getSession': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'organizations.cloudAgentNext.getSessionMessagesPage': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  'organizations.cloudAgentNext.getWorktreeChanges': KILO_API_UTS_SCOPES.cloudAgentSessionsRead,

  'activeSessions.createWebTicket': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.prepareSession': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.initiateFromPreparedSession': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.sendMessage': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.answerQuestion': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.answerPermission': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.interruptSession': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'cloudAgentNext.rejectQuestion': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  // A refresh captures a new snapshot and replaces the stored one: it is a write, not a read.
  'cloudAgentNext.refreshWorktreeChanges': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.refreshWorktreeChanges':
    KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.prepareSession': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.initiateFromPreparedSession':
    KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.sendMessage': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.answerQuestion': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.answerPermission': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.interruptSession': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  'organizations.cloudAgentNext.rejectQuestion': KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
};

/**
 * The UTS policy of one `/api/trpc` request, from its parsed procedure paths. A request with no
 * listed procedure is not opted in and keeps the legacy bearer only, whatever the mode. A request
 * whose procedures all share one scope accepts a token for that scope. Any other request needs
 * more than one scope: a UTS token gets 403, and a legacy bearer follows the mode as on every
 * opted-in request (`KILO_API_UTS_MIXED_SCOPES`). No procedure accepts a delegated token.
 */
/** The one procedure family whose input names an organization the credential may be bound to. */
const TARGET_BOUND_ORGANIZATION_PREFIX = 'organizations.cloudAgentNext.';

/** Whether every call of this request is a target-bound Cloud Agent organization procedure. */
export function kiloApiUtsProcedureIsTargetBound(
  info: ControlPlaneRequestInfo | undefined
): boolean {
  const calls = info?.calls ?? [];
  return (
    calls.length > 0 &&
    calls.every(
      ({ path }) =>
        path.startsWith(TARGET_BOUND_ORGANIZATION_PREFIX) &&
        Object.hasOwn(KILO_API_UTS_PROCEDURE_SCOPES, path)
    )
  );
}

export function kiloApiUtsProcedurePolicy(
  info: ControlPlaneRequestInfo | undefined,
  signedOrganizationId?: string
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
  // A signed organization selects only a target-bound Cloud Agent procedure, whose own middleware
  // compares the input target with it before any membership check. Every other procedure is
  // personal: a signed-organization token is refused there, and a personal grant reaches an
  // organization procedure without the claim, where the membership check applies.
  return kiloApiUtsProcedureIsTargetBound(info) && signedOrganizationId !== undefined
    ? { scope, organizationId: signedOrganizationId }
    : { scope };
}

const signedOrganizationClaimsSchema = z.object({
  org: z
    .string()
    .transform(value => value.toLowerCase())
    .pipe(z.uuid())
    .optional(),
});

/**
 * The canonical signed organization a UTS bearer names, or undefined for a personal one. Called
 * only for an opted-in, target-bound Cloud Agent call: it classifies the bearer family first and
 * decodes claims only for a UTS access token. The gate verifies the signature; this reads the one
 * claim that selects the organization policy.
 */
export async function utsSignedOrganizationId(
  authorization: string | null
): Promise<string | undefined> {
  const token = extractBearerToken(authorization);
  if (token === null) return undefined;
  const transport = await import('@kilocode/web-shared/lib/user/kilo-api-uts-transport');
  if (transport.kiloApiBearerFamily(token) !== 'uts') return undefined;
  try {
    const parsed = signedOrganizationClaimsSchema.safeParse(decodeJwt(token));
    return parsed.success ? parsed.data.org : undefined;
  } catch {
    return undefined;
  }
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
