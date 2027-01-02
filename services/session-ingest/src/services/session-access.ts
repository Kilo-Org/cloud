import { getWorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { hasOrganizationAccess } from '@kilocode/worker-utils';
import { queryAccessibleKiloSessionWithSessionScope } from '@kilocode/worker-utils/cloud-agent-session-access';
import type { HonoExecutionContext } from '@kilocode/worker-utils/sts-sender';
import type { Env } from '../env';
import { getSessionAccessCacheDO } from '../dos/SessionAccessCacheDO';
import type { IngestBatch } from '../types/session-sync';
import { dbFailureFields } from '../util/db-failure';
import { readCommittedSessionRetirement } from './session-creation-fence';

export type AccessibleKiloSession = {
  kiloSessionId: string;
  organizationId: string | null;
  cloudAgentSessionScopeId: string | null;
};

type ResolveAccessibleKiloSessionParams = {
  kiloUserId: string;
  kiloSessionId: string;
  expectedCloudAgentSessionScopeId?: string;
  personalOnly?: boolean;
  expectedOrganizationId?: string | null;
};

export async function isPersonalDiffSession(env: Env, kiloUserId: string, kiloSessionId: string) {
  const [row] = await getWorkerDb(env.HYPERDRIVE.connectionString)
    .select({ sessionId: cli_sessions_v2.session_id })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.session_id, kiloSessionId),
        eq(cli_sessions_v2.kilo_user_id, kiloUserId),
        isNull(cli_sessions_v2.organization_id),
        isNull(cli_sessions_v2.cloud_agent_session_id),
        isNull(cli_sessions_v2.cloud_agent_session_scope_id),
        isNull(cli_sessions_v2.cloud_agent_worktree_id)
      )
    )
    .limit(1);
  return row !== undefined;
}

export async function provePersonalDiffUpload(
  env: Env,
  kiloUserId: string,
  kiloSessionId: string,
  items: IngestBatch
): Promise<true | undefined> {
  let lastDiffIsPersonal = false;
  for (const item of items) {
    if (hasDiffOrganizationHint(item)) return undefined;
    if (item.type === 'session_diff') lastDiffIsPersonal = item.orgId === null;
  }
  if (!lastDiffIsPersonal) return undefined;
  // The direct path keeps its best-effort spirit: a failed provenance lookup writes the diff
  // without proof rather than failing the ingest. The queue calls `confirmPersonalDiffUpload`
  // directly so a transient database error propagates and the delivery retries.
  try {
    return await confirmPersonalDiffUpload(env, kiloUserId, kiloSessionId);
  } catch (error) {
    console.warn({
      event: 'personal_diff_provenance_lookup_failed',
      ...dbFailureFields('personal_diff_provenance_read', error),
    });
    return undefined;
  }
}

export function hasDiffOrganizationHint(item: IngestBatch[number]) {
  return (
    (item.type === 'kilo_meta' && item.data.orgId !== undefined) ||
    (item.type === 'session_diff' && item.orgId != null)
  );
}

export async function confirmPersonalDiffUpload(
  env: Env,
  kiloUserId: string,
  kiloSessionId: string
): Promise<true | undefined> {
  // `undefined` is the terminal authorization refusal: the row is not a personal session.
  // A database failure is not a refusal and must reach the queue as a transient error.
  return (await isPersonalDiffSession(env, kiloUserId, kiloSessionId)) ? true : undefined;
}

/**
 * Confirms a caller-verified session against the live database before an export reads it.
 * The authoritative lookup rejects deleted sessions, deleting workspaces, changed scopes and
 * stale organization membership; the direct membership check preserves the scoped route's
 * requirement that the owner still belongs to the asserted organization.
 */
export async function verifyVerifiedKiloSessionAccess(
  env: Env,
  params: {
    kiloUserId: string;
    sessionId: string;
    verifiedSession: AccessibleKiloSession;
  }
): Promise<AccessibleKiloSession | null> {
  const { kiloUserId, sessionId, verifiedSession } = params;
  if (verifiedSession.kiloSessionId !== sessionId) return null;
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  const accessibleSession = await queryAccessibleKiloSessionWithSessionScope(db, {
    kiloUserId,
    kiloSessionId: sessionId,
    expectedOrganizationId: verifiedSession.organizationId,
    ...(verifiedSession.cloudAgentSessionScopeId === null
      ? {}
      : { expectedCloudAgentSessionScopeId: verifiedSession.cloudAgentSessionScopeId }),
  });
  if (!accessibleSession) return null;
  if (
    accessibleSession.organizationId !== null &&
    !(await hasOrganizationAccess(db, {
      kiloUserId,
      organizationId: accessibleSession.organizationId,
    }))
  ) {
    return null;
  }
  return accessibleSession;
}

export async function resolveAccessibleKiloSession(
  env: Env,
  params: ResolveAccessibleKiloSessionParams,
  executionContext?: HonoExecutionContext
): Promise<AccessibleKiloSession | null> {
  if (params.personalOnly) {
    // An upload can move a session into an organization after a cached personal admission, so
    // this read never trusts the cache. The manifest is checked first: a rowless hosted chat is
    // still a personal session, and the legacy row is only the transition fallback.
    return queryAccessibleKiloSessionWithSessionScope(
      getWorkerDb(env.HYPERDRIVE.connectionString),
      {
        kiloUserId: params.kiloUserId,
        kiloSessionId: params.kiloSessionId,
        expectedOrganizationId: null,
        ...(params.expectedCloudAgentSessionScopeId === undefined
          ? {}
          : { expectedCloudAgentSessionScopeId: params.expectedCloudAgentSessionScopeId }),
      }
    );
  }
  if (params.expectedOrganizationId !== undefined) {
    return queryAccessibleKiloSessionWithSessionScope(
      getWorkerDb(env.HYPERDRIVE.connectionString),
      params
    );
  }

  const retirementSettled = readCommittedSessionRetirement(
    env,
    params.kiloUserId,
    params.kiloSessionId
  ).then(
    retired => ({ ok: true as const, retired }),
    (error: unknown) => ({ ok: false as const, error })
  );
  try {
    const cache = getSessionAccessCacheDO(env, {
      kiloUserId: params.kiloUserId,
    });
    const lookup = await cache.getAccessWithEpoch(params.kiloSessionId).catch(() => null);
    const cached = lookup?.access ?? null;
    if (
      cached &&
      (params.expectedCloudAgentSessionScopeId === undefined ||
        cached.cloudAgentSessionScopeId === params.expectedCloudAgentSessionScopeId)
    ) {
      // SQL commits retirement before cleanup reaches the access cache or transcript.
      const retirement = await retirementSettled;
      if (!retirement.ok) throw retirement.error;
      if (retirement.retired) {
        return null;
      }
      return {
        kiloSessionId: cached.sessionId,
        organizationId: cached.organizationId,
        cloudAgentSessionScopeId: cached.cloudAgentSessionScopeId,
      };
    }

    const db = getWorkerDb(env.HYPERDRIVE.connectionString);
    const session = await queryAccessibleKiloSessionWithSessionScope(db, params);
    if (!session) {
      return null;
    }
    const normalizedSession = {
      ...session,
      cloudAgentSessionScopeId: session.cloudAgentSessionScopeId ?? null,
    };

    if (lookup !== null) {
      const cacheWrite = Promise.resolve()
        .then(() =>
          cache.putValidated(
            {
              sessionId: normalizedSession.kiloSessionId,
              organizationId: normalizedSession.organizationId,
              cloudAgentSessionScopeId: normalizedSession.cloudAgentSessionScopeId,
            },
            lookup.epoch
          )
        )
        .catch(() => undefined);
      if (executionContext) {
        // A failed cache write does not invalidate the authoritative database result.
        executionContext.waitUntil(cacheWrite);
      } else {
        await cacheWrite;
      }
    }

    return normalizedSession;
  } finally {
    await retirementSettled;
  }
}
