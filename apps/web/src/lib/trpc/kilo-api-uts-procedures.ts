import type { ControlPlaneRequestInfo } from '@kilocode/web-shared/lib/trpc/control-plane-budget';
import {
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
  'feedback.submit': KILO_API_UTS_SCOPES.feedbackWrite,
};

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
  return scope === undefined ? undefined : { scope };
}

/**
 * `responseMeta` for `/api/trpc`: when the UTS gate refused the request in context creation, the
 * response carries the gate's status and its challenge, `Retry-After` and `no-store` headers.
 */
export function kiloApiUtsResponseMeta(
  errors: readonly { cause?: unknown }[]
): { status: number; headers: Record<string, string> } | null {
  const refusal = errors.find(error => error.cause instanceof KiloApiUtsRefusal)?.cause;
  if (!(refusal instanceof KiloApiUtsRefusal)) return null;
  const headers: Record<string, string> = {};
  for (const name of KILO_API_UTS_REFUSAL_HEADERS) {
    const value = refusal.response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return { status: refusal.response.status, headers };
}
