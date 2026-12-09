import type { WorkerDb } from '@kilocode/db/client';
import { cloudAgentSessionIdSchema } from '@kilocode/session-ingest-contracts';
import {
  cli_sessions_v2,
  cloud_agent_worktrees,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { and, eq, isNull, or } from 'drizzle-orm';
import {
  activeOrganizationJoinCondition,
  organizationMembershipJoinCondition,
  parentOrganizationJoinCondition,
  parentOrganizationMembershipJoinCondition,
  parentOrganizationsTable,
  parentOrganizationMembershipsTable,
  personalOrInheritedOrganizationCondition,
} from './organization-membership';

export type AccessibleSession = {
  kiloSessionId: string;
  organizationId: string | null;
};

export type AccessibleKiloSession = AccessibleSession & {
  cloudAgentSessionScopeId: string | null;
};

/** Established name used by Cloud Agent consumers. */
export type AccessibleCloudAgentSession = AccessibleSession;

type SessionAccessDb = Pick<WorkerDb, 'select'>;

type AccessibleCloudAgentSessionQuery = {
  kiloUserId: string;
  cloudAgentSessionId: string;
  expectedOrganizationId?: string | null;
};

type AccessibleKiloSessionQuery = {
  kiloUserId: string;
  kiloSessionId: string;
  expectedCloudAgentSessionScopeId?: string;
  expectedOrganizationId?: string | null;
};

type AccessibleSessionQuery = AccessibleCloudAgentSessionQuery | AccessibleKiloSessionQuery;

async function queryAccessibleSession(
  db: SessionAccessDb,
  query: AccessibleSessionQuery
): Promise<AccessibleKiloSession | null> {
  const membershipJoin = organizationMembershipJoinCondition({
    kiloUserId: query.kiloUserId,
    organizationIdColumn: cli_sessions_v2.organization_id,
  });
  const organizationJoin = activeOrganizationJoinCondition(cli_sessions_v2.organization_id);
  const { expectedOrganizationId } = query;
  const scopeCondition =
    expectedOrganizationId === null
      ? isNull(cli_sessions_v2.organization_id)
      : expectedOrganizationId !== undefined
        ? and(
            eq(cli_sessions_v2.organization_id, expectedOrganizationId),
            personalOrInheritedOrganizationCondition(cli_sessions_v2.organization_id)
          )
        : personalOrInheritedOrganizationCondition(cli_sessions_v2.organization_id);
  const sessionCondition =
    'cloudAgentSessionId' in query
      ? eq(cli_sessions_v2.cloud_agent_session_id, query.cloudAgentSessionId)
      : eq(cli_sessions_v2.session_id, query.kiloSessionId);

  const rows = await db
    .select({
      kiloSessionId: cli_sessions_v2.session_id,
      organizationId: cli_sessions_v2.organization_id,
      cloudAgentSessionScopeId: cli_sessions_v2.cloud_agent_session_scope_id,
    })
    .from(cli_sessions_v2)
    .leftJoin(organization_memberships, membershipJoin)
    .leftJoin(organizations, organizationJoin)
    .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .leftJoin(
      parentOrganizationMembershipsTable,
      parentOrganizationMembershipJoinCondition(query.kiloUserId)
    )
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, query.kiloUserId),
        sessionCondition,
        scopeCondition,
        'expectedCloudAgentSessionScopeId' in query &&
          query.expectedCloudAgentSessionScopeId !== undefined
          ? eq(cli_sessions_v2.cloud_agent_session_scope_id, query.expectedCloudAgentSessionScopeId)
          : undefined
      )
    )
    .limit(1);

  return rows[0] ?? null;
}

export async function queryAccessibleCloudAgentSession(
  db: SessionAccessDb,
  query: AccessibleCloudAgentSessionQuery
): Promise<AccessibleCloudAgentSession | null> {
  const session = await queryAccessibleSession(db, query);
  return session
    ? { kiloSessionId: session.kiloSessionId, organizationId: session.organizationId }
    : null;
}

export type AccessibleWorktree = {
  worktreeId: string;
  kiloUserId: string;
  organizationId: string | null;
};

/**
 * Authorizes one workspace from its own row, without a chat. The caller must be
 * the exact owner in the exact personal or organization scope, with a live
 * organization membership where the workspace is organization-scoped. Another
 * member of the same organization is not the owner of this workspace. A
 * workspace whose deletion has started is not accessible.
 */
export async function resolveWorktreeAccess(
  db: SessionAccessDb,
  query: { kiloUserId: string; worktreeId: string; organizationId: string | null }
): Promise<AccessibleWorktree | null> {
  const membershipJoin = organizationMembershipJoinCondition({
    kiloUserId: query.kiloUserId,
    organizationIdColumn: cloud_agent_worktrees.organization_id,
  });
  const [row] = await db
    .select({
      worktreeId: cloud_agent_worktrees.worktree_id,
      kiloUserId: cloud_agent_worktrees.kilo_user_id,
      organizationId: cloud_agent_worktrees.organization_id,
    })
    .from(cloud_agent_worktrees)
    .leftJoin(organization_memberships, membershipJoin)
    .leftJoin(organizations, activeOrganizationJoinCondition(cloud_agent_worktrees.organization_id))
    .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .leftJoin(
      parentOrganizationMembershipsTable,
      parentOrganizationMembershipJoinCondition(query.kiloUserId)
    )
    .where(
      and(
        eq(cloud_agent_worktrees.worktree_id, query.worktreeId),
        eq(cloud_agent_worktrees.kilo_user_id, query.kiloUserId),
        query.organizationId === null
          ? isNull(cloud_agent_worktrees.organization_id)
          : eq(cloud_agent_worktrees.organization_id, query.organizationId),
        personalOrInheritedOrganizationCondition(cloud_agent_worktrees.organization_id),
        isNull(cloud_agent_worktrees.deletion_started_at),
        isNull(cloud_agent_worktrees.deletion_completed_at)
      )
    )
    .limit(1);
  return row ?? null;
}

export async function queryPersonalRuntimeControlTarget(
  db: SessionAccessDb,
  kiloUserId: string,
  cloudAgentSessionId: string
): Promise<{ kiloSessionId: string; worktreeId: string | null } | null> {
  if (!cloudAgentSessionIdSchema.safeParse(cloudAgentSessionId).success) return null;
  const [target] = await db
    .select({
      kiloSessionId: cli_sessions_v2.session_id,
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
    })
    .from(cli_sessions_v2)
    .leftJoin(
      cloud_agent_worktrees,
      eq(cli_sessions_v2.cloud_agent_worktree_id, cloud_agent_worktrees.worktree_id)
    )
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, kiloUserId),
        eq(cli_sessions_v2.cloud_agent_session_id, cloudAgentSessionId),
        isNull(cli_sessions_v2.organization_id),
        isNull(cli_sessions_v2.parent_session_id),
        or(
          isNull(cli_sessions_v2.cloud_agent_session_scope_id),
          eq(cli_sessions_v2.cloud_agent_session_scope_id, cloudAgentSessionId)
        ),
        or(
          isNull(cli_sessions_v2.cloud_agent_worktree_id),
          and(
            eq(cloud_agent_worktrees.kilo_user_id, kiloUserId),
            isNull(cloud_agent_worktrees.organization_id),
            isNull(cloud_agent_worktrees.deletion_started_at)
          )
        )
      )
    )
    .limit(1);
  return target ?? null;
}

export async function queryOrgPendingInteractionsTarget(
  db: SessionAccessDb,
  target: { kiloUserId: string; organizationId: string; cloudAgentSessionId: string }
): Promise<{ kiloSessionId: string; worktreeId: string } | null> {
  const [session, other] = await db
    .select({
      kiloSessionId: cli_sessions_v2.session_id,
      worktreeId: cloud_agent_worktrees.worktree_id,
    })
    .from(cli_sessions_v2)
    .innerJoin(organizations, activeOrganizationJoinCondition(cli_sessions_v2.organization_id))
    .innerJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        kiloUserId: target.kiloUserId,
        organizationIdColumn: cli_sessions_v2.organization_id,
      })
    )
    .innerJoin(
      cloud_agent_worktrees,
      and(
        eq(cloud_agent_worktrees.worktree_id, cli_sessions_v2.cloud_agent_worktree_id),
        eq(cloud_agent_worktrees.kilo_user_id, cli_sessions_v2.kilo_user_id),
        eq(cloud_agent_worktrees.organization_id, cli_sessions_v2.organization_id),
        isNull(cloud_agent_worktrees.deletion_started_at)
      )
    )
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, target.kiloUserId),
        eq(cli_sessions_v2.organization_id, target.organizationId),
        eq(cli_sessions_v2.cloud_agent_session_id, target.cloudAgentSessionId)
      )
    )
    .limit(2);
  return session && !other ? session : null;
}

export const workspaceChatTargetErrors = {
  not_found: 'The target Cloud Agent chat was not found. It may have been deleted.',
  not_owner: 'The trigger must run as the owner of the target Cloud Agent chat.',
  scope_mismatch:
    'The target Cloud Agent chat must be in the same organization or personal scope as the trigger.',
  no_workspace: 'The target Cloud Agent chat does not belong to a registered workspace.',
} as const;

export async function checkWorkspaceChatTarget(
  db: SessionAccessDb,
  {
    cloudAgentSessionId,
    userId,
    organizationId,
  }: {
    cloudAgentSessionId: string;
    userId: string;
    organizationId: string | null;
  }
): Promise<keyof typeof workspaceChatTargetErrors | null> {
  const [chat] = await db
    .select({
      userId: cli_sessions_v2.kilo_user_id,
      organizationId: cli_sessions_v2.organization_id,
      worktreeId: cloud_agent_worktrees.worktree_id,
      workspaceOwner: cloud_agent_worktrees.kilo_user_id,
      workspaceOrganization: cloud_agent_worktrees.organization_id,
      deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
    })
    .from(cli_sessions_v2)
    .leftJoin(
      cloud_agent_worktrees,
      eq(cli_sessions_v2.cloud_agent_worktree_id, cloud_agent_worktrees.worktree_id)
    )
    .where(eq(cli_sessions_v2.cloud_agent_session_id, cloudAgentSessionId))
    .limit(1);

  if (!chat) return 'not_found';
  if (chat.userId !== userId) return 'not_owner';
  if (chat.organizationId !== organizationId) return 'scope_mismatch';
  if (
    !chat.worktreeId ||
    chat.workspaceOwner !== userId ||
    chat.workspaceOrganization !== organizationId
  ) {
    return 'no_workspace';
  }
  return chat.deletionStartedAt ? 'not_found' : null;
}

export async function queryAccessibleKiloSession(
  db: SessionAccessDb,
  query: AccessibleKiloSessionQuery
): Promise<AccessibleSession | null> {
  const session = await queryAccessibleSession(db, query);
  return session
    ? { kiloSessionId: session.kiloSessionId, organizationId: session.organizationId }
    : null;
}

export async function queryAccessibleKiloSessionWithSessionScope(
  db: SessionAccessDb,
  query: AccessibleKiloSessionQuery
): Promise<AccessibleKiloSession | null> {
  return queryAccessibleSession(db, query);
}
