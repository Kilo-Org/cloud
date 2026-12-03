import { getWorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { queryAccessibleKiloSessionWithSessionScope } from '@kilocode/worker-utils/cloud-agent-session-access';
import type { Env } from '../env';
import { getSessionAccessCacheDO } from '../dos/SessionAccessCacheDO';
import { withDORetry } from '@kilocode/worker-utils';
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

export async function resolveAccessibleKiloSession(
  env: Env,
  params: ResolveAccessibleKiloSessionParams
): Promise<AccessibleKiloSession | null> {
  if (params.personalOnly) {
    // An upload can move a session into an organization after a cached personal admission.
    const db = getWorkerDb(env.HYPERDRIVE.connectionString);
    const [row] = await db
      .select({
        kiloSessionId: cli_sessions_v2.session_id,
        organizationId: cli_sessions_v2.organization_id,
        cloudAgentSessionScopeId: cli_sessions_v2.cloud_agent_session_scope_id,
      })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.session_id, params.kiloSessionId),
          eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
          isNull(cli_sessions_v2.organization_id),
          params.expectedCloudAgentSessionScopeId === undefined
            ? undefined
            : eq(
                cli_sessions_v2.cloud_agent_session_scope_id,
                params.expectedCloudAgentSessionScopeId
              )
        )
      )
      .limit(1);
    return row ?? null;
  }
  if (params.expectedOrganizationId !== undefined) {
    return queryAccessibleKiloSessionWithSessionScope(
      getWorkerDb(env.HYPERDRIVE.connectionString),
      params
    );
  }

  const cached = await withDORetry(
    () => getSessionAccessCacheDO(env, { kiloUserId: params.kiloUserId }),
    sessionCache => sessionCache.getAccess(params.kiloSessionId),
    'SessionAccessCacheDO.getAccess'
  ).catch(() => null);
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
  const session = await queryAccessibleKiloSessionWithSessionScope(db, params);
  if (!session) {
    return null;
  }
  const normalizedSession = {
    ...session,
    cloudAgentSessionScopeId: session.cloudAgentSessionScopeId ?? null,
  };

  try {
    await withDORetry(
      () => getSessionAccessCacheDO(env, { kiloUserId: params.kiloUserId }),
      sessionCache =>
        sessionCache.putValidated({
          sessionId: normalizedSession.kiloSessionId,
          organizationId: normalizedSession.organizationId,
          cloudAgentSessionScopeId: normalizedSession.cloudAgentSessionScopeId,
        }),
      'SessionAccessCacheDO.putValidated'
    );
  } catch {
    // A failed cache write does not invalidate the authoritative database result.
  }

  return normalizedSession;
}
