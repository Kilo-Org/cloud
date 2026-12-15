import { getWorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import {
  queryAccessibleKiloSessionWithSessionScope,
  queryRetiringHostedSession,
} from '@kilocode/worker-utils/cloud-agent-session-access';
import type { Env } from '../env';
import { getSessionAccessCacheDO } from '../dos/SessionAccessCacheDO';
import type { IngestBatch } from '../types/session-sync';
import { dbFailureFields } from '../util/db-failure';
import { readCommittedSessionRetirement } from './session-creation-fence';
import { readHostedSessionSummary } from './hosted-share';
import { hasOrganizationAccess } from '@kilocode/worker-utils';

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
 * A rowless hosted chat has no legacy row: its existence, tenant and Cloud Agent binding come from
 * the Session Sync summary index. The caller keeps its normal tenant rule, and an organization
 * session still requires live membership.
 */
async function hostedSummarySession(
  env: Env,
  params: ResolveAccessibleKiloSessionParams
): Promise<AccessibleKiloSession | null> {
  const summary = await readHostedSessionSummary(env, {
    userId: params.kiloUserId,
    sessionId: params.kiloSessionId,
  });
  if (summary === null || summary.cloudAgentSessionId === null) return null;
  // The DB paths enforce the asserted Cloud Agent scope; this fallback must answer for exactly
  // that scope or a caller can reach a rowless session under another runtime binding.
  if (
    params.expectedCloudAgentSessionScopeId !== undefined &&
    summary.cloudAgentSessionId !== params.expectedCloudAgentSessionScopeId
  ) {
    return null;
  }
  const organizationId = summary.tenant.type === 'organization' ? summary.tenant.id : null;
  if (params.personalOnly && organizationId !== null) return null;
  if (
    params.expectedOrganizationId !== undefined &&
    organizationId !== params.expectedOrganizationId
  )
    return null;
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  if (
    organizationId !== null &&
    !(await hasOrganizationAccess(db, {
      kiloUserId: params.kiloUserId,
      organizationId,
    }))
  )
    return null;
  // A summary stays live until its tombstone reaches Session Sync. A retired session, or one
  // named by a workspace whose deletion started or completed, is already gone for access.
  if (
    await queryRetiringHostedSession(db, {
      kiloUserId: params.kiloUserId,
      kiloSessionId: params.kiloSessionId,
      organizationId,
    })
  )
    return null;
  return {
    kiloSessionId: params.kiloSessionId,
    organizationId,
    cloudAgentSessionScopeId: summary.cloudAgentSessionId,
  };
}

export async function resolveAccessibleKiloSession(
  env: Env,
  params: ResolveAccessibleKiloSessionParams
): Promise<AccessibleKiloSession | null> {
  if (params.personalOnly) {
    // An upload can move a session into an organization after a cached personal admission, so
    // this read never trusts the cache. The manifest is checked first: a rowless hosted chat is
    // still a personal session, and the legacy row is only the transition fallback.
    const session = await queryAccessibleKiloSessionWithSessionScope(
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
    return session ?? (await hostedSummarySession(env, params));
  }
  if (params.expectedOrganizationId !== undefined) {
    const session = await queryAccessibleKiloSessionWithSessionScope(
      getWorkerDb(env.HYPERDRIVE.connectionString),
      params
    );
    return session ?? (await hostedSummarySession(env, params));
  }

  const cached = await getSessionAccessCacheDO(env, {
    kiloUserId: params.kiloUserId,
  })
    .getAccess(params.kiloSessionId)
    .catch(() => null);
  if (
    cached &&
    (params.expectedCloudAgentSessionScopeId === undefined ||
      cached.cloudAgentSessionScopeId === params.expectedCloudAgentSessionScopeId)
  ) {
    // SQL commits retirement before cleanup reaches the access cache or transcript.
    if (await readCommittedSessionRetirement(env, params.kiloUserId, params.kiloSessionId)) {
      return null;
    }
    return {
      kiloSessionId: cached.sessionId,
      organizationId: cached.organizationId,
      cloudAgentSessionScopeId: cached.cloudAgentSessionScopeId,
    };
  }

  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  const session =
    (await queryAccessibleKiloSessionWithSessionScope(db, params)) ??
    (await hostedSummarySession(env, params));
  if (!session) {
    return null;
  }
  const normalizedSession = {
    ...session,
    cloudAgentSessionScopeId: session.cloudAgentSessionScopeId ?? null,
  };

  try {
    await getSessionAccessCacheDO(env, { kiloUserId: params.kiloUserId }).putValidated({
      sessionId: normalizedSession.kiloSessionId,
      organizationId: normalizedSession.organizationId,
      cloudAgentSessionScopeId: normalizedSession.cloudAgentSessionScopeId,
    });
  } catch {
    // A failed cache write does not invalidate the authoritative database result.
  }

  return normalizedSession;
}
