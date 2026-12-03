import { cli_sessions_v2 } from '@kilocode/db/schema';
import { eq, isNull, type SQL } from 'drizzle-orm';

/**
 * The runtime Session Ingest token (`@kilocode/uts-contracts`, `session-ingest-runtime.ts`): a
 * runtime writer (a Cloud Agent worktree runtime, a bot or automation session, a runtime
 * delegation) writes one root session's transcript with a token the Cloud Agent workload holds
 * for that session's owner. With `SESSION_INGEST_RUNTIME_WRITE=on` the token opens exactly:
 *
 * - `POST /api/session` with `sessionId` = the root: registers the root in the token's tenant;
 * - `POST /api/session/<root>/ingest`: the scoped upload into that tenant;
 * - `POST /api/session/<root>/title`;
 * - `GET /api/session/<root>/export`.
 *
 * Every request is bound to the token's `sub` (the owner), `org` (the tenant, or personal) and
 * `root_session_id`; any other session or tenant is refused, with no fallback to another
 * credential. Every other route refuses the token: no other route selects the runtime gate route.
 */
export type RuntimeIngestSession = { rootSessionId: string; organizationId: string | null };

export const RUNTIME_SESSION_REFUSED = { success: false, error: 'session_not_in_grant' } as const;

/** Whether a runtime token may act on `sessionId`; always true for every other caller. */
export function runtimeSessionAllowed(
  runtime: RuntimeIngestSession | undefined,
  sessionId: string
): boolean {
  return runtime === undefined || runtime.rootSessionId === sessionId;
}

/** The `cli_sessions_v2` rows of the runtime token's tenant. */
export function runtimeTenantCondition(runtime: RuntimeIngestSession): SQL {
  return runtime.organizationId === null
    ? isNull(cli_sessions_v2.organization_id)
    : eq(cli_sessions_v2.organization_id, runtime.organizationId);
}
