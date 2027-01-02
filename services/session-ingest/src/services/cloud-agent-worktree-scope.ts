import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';

import {
  activeMembershipAccountCondition,
  liveOrganizationCondition,
} from '@kilocode/db/organization-export-access';
import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2, organization_memberships, organizations } from '@kilocode/db/schema';
import type { CloudAgentSessionScopeV2 } from '@kilocode/session-ingest-contracts';

export const CLOUD_AGENT_SCOPE_MAX_ANCESTRY_DEPTH = 32;

type WorktreeScopeDb = Pick<WorkerDb, 'execute'>;

export type AncestryNode = {
  sessionId: string;
  parentSessionId: string | null;
  cloudAgentSessionId: string | null;
  cloudAgentSessionScopeId: string | null;
};

export type ScopedSessionRow = AncestryNode & {
  organizationId: string | null;
  cloudAgentWorktreeId: string | null;
};

export function worktreeScopeCondition(
  kiloUserId: string,
  scope: CloudAgentSessionScopeV2
): SQL | undefined {
  return and(
    eq(cli_sessions_v2.kilo_user_id, kiloUserId),
    scope.organizationId === null
      ? isNull(cli_sessions_v2.organization_id)
      : eq(cli_sessions_v2.organization_id, scope.organizationId),
    eq(cli_sessions_v2.cloud_agent_worktree_id, scope.worktreeId)
  );
}

export function scopedSessionCondition(
  kiloUserId: string,
  scope: CloudAgentSessionScopeV2,
  rootScopeId: string
): SQL | undefined {
  return and(
    worktreeScopeCondition(kiloUserId, scope),
    eq(cli_sessions_v2.cloud_agent_session_scope_id, rootScopeId)
  );
}

const combinedResolutionRowSchema = z.object({
  targetSessionId: z.string(),
  targetParentSessionId: z.string().nullable(),
  targetOrganizationId: z.string().nullable(),
  targetCloudAgentSessionId: z.string().nullable(),
  targetCloudAgentSessionScopeId: z.string().nullable(),
  targetCloudAgentWorktreeId: z.string().nullable(),
  rootSessionId: z.string().nullable(),
  rootParentSessionId: z.string().nullable(),
  rootCloudAgentSessionId: z.string().nullable(),
  rootCloudAgentSessionScopeId: z.string().nullable(),
});

type ScopedResolution = { target: ScopedSessionRow; root: AncestryNode | null };

function organizationAccessCondition(
  kiloUserId: string,
  scope: CloudAgentSessionScopeV2
): SQL | undefined {
  if (scope.organizationId === null) return undefined;
  return sql`EXISTS (
    SELECT 1
    FROM ${organization_memberships}
    INNER JOIN ${organizations}
      ON ${and(
        eq(organizations.id, organization_memberships.organization_id),
        liveOrganizationCondition(organizations)
      )}
    WHERE ${and(
      eq(organization_memberships.organization_id, scope.organizationId),
      eq(organization_memberships.kilo_user_id, kiloUserId),
      activeMembershipAccountCondition(organization_memberships)
    )}
  )`;
}

function parentWorktreeScopeCondition(kiloUserId: string, scope: CloudAgentSessionScopeV2): SQL {
  return sql`parent.kilo_user_id = ${kiloUserId}
    AND ${
      scope.organizationId === null
        ? sql`parent.organization_id IS NULL`
        : sql`parent.organization_id = ${scope.organizationId}`
    }
    AND parent.cloud_agent_worktree_id = ${scope.worktreeId}`;
}

async function resolveScopedTargetAndRoot(
  db: WorktreeScopeDb,
  params: { kiloUserId: string; sessionId: string; scope: CloudAgentSessionScopeV2 }
): Promise<ScopedResolution | null> {
  const { kiloUserId, sessionId, scope } = params;
  const result = await db.execute(sql`
    WITH RECURSIVE
    scoped_target AS (
      SELECT session_id, parent_session_id, organization_id, cloud_agent_session_id,
        cloud_agent_session_scope_id, cloud_agent_worktree_id
      FROM ${cli_sessions_v2}
      WHERE ${and(
        eq(cli_sessions_v2.session_id, sessionId),
        worktreeScopeCondition(kiloUserId, scope),
        organizationAccessCondition(kiloUserId, scope)
      )}
      LIMIT 1
    ),
    ancestry AS (
      SELECT parent.session_id, parent.parent_session_id,
        parent.cloud_agent_session_id, parent.cloud_agent_session_scope_id,
        1 AS depth, ARRAY[parent.session_id] AS path
      FROM ${cli_sessions_v2} parent
      INNER JOIN scoped_target ON parent.session_id = scoped_target.parent_session_id
      WHERE scoped_target.parent_session_id IS NOT NULL
        AND ${parentWorktreeScopeCondition(kiloUserId, scope)}
      UNION ALL
      SELECT parent.session_id, parent.parent_session_id,
        parent.cloud_agent_session_id, parent.cloud_agent_session_scope_id,
        ancestry.depth + 1, ancestry.path || parent.session_id
      FROM ${cli_sessions_v2} parent
      INNER JOIN ancestry ON parent.session_id = ancestry.parent_session_id
      WHERE ${parentWorktreeScopeCondition(kiloUserId, scope)}
        AND ancestry.depth < ${CLOUD_AGENT_SCOPE_MAX_ANCESTRY_DEPTH}
        AND NOT (parent.session_id = ANY(ancestry.path))
    )
    SELECT target.session_id AS "targetSessionId",
      target.parent_session_id AS "targetParentSessionId",
      target.organization_id AS "targetOrganizationId",
      target.cloud_agent_session_id AS "targetCloudAgentSessionId",
      target.cloud_agent_session_scope_id AS "targetCloudAgentSessionScopeId",
      target.cloud_agent_worktree_id AS "targetCloudAgentWorktreeId",
      root.session_id AS "rootSessionId",
      root.parent_session_id AS "rootParentSessionId",
      root.cloud_agent_session_id AS "rootCloudAgentSessionId",
      root.cloud_agent_session_scope_id AS "rootCloudAgentSessionScopeId"
    FROM scoped_target target
    LEFT JOIN ancestry root ON root.parent_session_id IS NULL
  `);
  const row = result.rows[0];
  if (row === undefined) return null;
  const parsed = combinedResolutionRowSchema.parse(row);
  const target: ScopedSessionRow = {
    sessionId: parsed.targetSessionId,
    parentSessionId: parsed.targetParentSessionId,
    organizationId: parsed.targetOrganizationId,
    cloudAgentSessionId: parsed.targetCloudAgentSessionId,
    cloudAgentSessionScopeId: parsed.targetCloudAgentSessionScopeId,
    cloudAgentWorktreeId: parsed.targetCloudAgentWorktreeId,
  };
  if (parsed.rootSessionId === null || parsed.rootParentSessionId !== null) {
    return { target, root: null };
  }
  return {
    target,
    root: {
      sessionId: parsed.rootSessionId,
      parentSessionId: null,
      cloudAgentSessionId: parsed.rootCloudAgentSessionId,
      cloudAgentSessionScopeId: parsed.rootCloudAgentSessionScopeId,
    },
  };
}

export type ScopedChildSessionResolution =
  | { kind: 'denied' }
  | { kind: 'ok'; rootScopeId: string; memberRootSessionId: string };

export type CachedScopedChildSessionAccess = {
  organizationId: string | null;
  cloudAgentSessionScopeId: string;
  cloudAgentWorktreeId: string;
  memberRootKiloSessionId: string;
};

/** Validates cached scoped child attributes against the asserted v2 scope. */
export function resolveScopedChildSessionCacheHit(
  cached: CachedScopedChildSessionAccess | null,
  scope: CloudAgentSessionScopeV2
): { kind: 'ok'; rootScopeId: string; memberRootSessionId: string } | null {
  if (!cached) return null;
  if (cached.organizationId !== scope.organizationId) return null;
  if (cached.cloudAgentWorktreeId !== scope.worktreeId) return null;
  if (!scope.memberRootKiloSessionIds.includes(cached.memberRootKiloSessionId)) return null;
  return {
    kind: 'ok',
    rootScopeId: cached.cloudAgentSessionScopeId,
    memberRootSessionId: cached.memberRootKiloSessionId,
  };
}

export async function resolveScopedChildSession(
  db: WorktreeScopeDb,
  params: { kiloUserId: string; sessionId: string; scope: CloudAgentSessionScopeV2 }
): Promise<ScopedChildSessionResolution> {
  const { scope } = params;
  const resolution = await resolveScopedTargetAndRoot(db, params);
  if (!resolution) return { kind: 'denied' };
  const { target, root: memberRoot } = resolution;
  if (
    !memberRoot ||
    target.parentSessionId === null ||
    target.cloudAgentSessionScopeId === null ||
    !scope.memberRootKiloSessionIds.includes(memberRoot.sessionId)
  ) {
    return { kind: 'denied' };
  }

  const rootScopeId = memberRoot.cloudAgentSessionScopeId ?? memberRoot.cloudAgentSessionId;
  if (rootScopeId === null || target.cloudAgentSessionScopeId !== rootScopeId) {
    return { kind: 'denied' };
  }
  return { kind: 'ok', rootScopeId, memberRootSessionId: memberRoot.sessionId };
}

export type ScopedCreateParentResolution =
  | { kind: 'denied' }
  | { kind: 'ok'; parent: ScopedSessionRow; memberRoot: AncestryNode; memberRootScopeId: string };

export async function resolveScopedCreateParent(
  db: WorktreeScopeDb,
  params: { kiloUserId: string; parentSessionId: string; scope: CloudAgentSessionScopeV2 }
): Promise<ScopedCreateParentResolution> {
  const { scope } = params;
  const resolution = await resolveScopedTargetAndRoot(db, {
    kiloUserId: params.kiloUserId,
    sessionId: params.parentSessionId,
    scope,
  });
  if (!resolution) return { kind: 'denied' };
  const { target: parent, root } = resolution;
  const memberRoots = new Set(scope.memberRootKiloSessionIds);
  let memberRoot: AncestryNode;
  if (parent.parentSessionId === null) {
    if (!memberRoots.has(parent.sessionId)) return { kind: 'denied' };
    memberRoot = parent;
  } else {
    if (!root || !memberRoots.has(root.sessionId)) return { kind: 'denied' };
    memberRoot = root;
  }

  const memberRootScopeId = memberRoot.cloudAgentSessionScopeId ?? memberRoot.cloudAgentSessionId;
  if (memberRootScopeId === null) return { kind: 'denied' };
  if (
    parent.cloudAgentSessionScopeId !== null &&
    parent.cloudAgentSessionScopeId !== memberRootScopeId
  ) {
    return { kind: 'denied' };
  }
  return { kind: 'ok', parent, memberRoot, memberRootScopeId };
}
