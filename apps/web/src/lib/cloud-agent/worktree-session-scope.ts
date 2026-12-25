import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import { activeOrganizationAccessSql } from '@kilocode/worker-utils/organization-membership';
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { isBindableSessionValue, type WorkspaceScope } from './workspace-scope';

/**
 * JSONB containment so the partial GIN index on `session_manifest` serves workspace lookups. A
 * manifest that is empty or not an array does not contain the probe and evaluates to false.
 * PostgreSQL rejects lone UTF-16 surrogates and NUL escapes when casting to jsonb; no stored
 * manifest value can carry either, so such an id matches nothing instead of raising a DB error.
 */
export function manifestContainsSessionValue(key: string, value: string | SQL): SQL {
  if (typeof value !== 'string') {
    return sql`${cloud_agent_worktrees.session_manifest} @> jsonb_build_array(jsonb_build_object(${key}::text, ${value}::text))`;
  }
  if (!isBindableSessionValue(value)) return sql`false`;
  const probe = JSON.stringify([{ [key]: value }]);
  return sql`${cloud_agent_worktrees.session_manifest} @> ${probe}::jsonb`;
}

/** The live `cloud_agent_worktrees` predicates every workspace read and mutation shares. */
export function workspaceScopeConditions(scope: WorkspaceScope): SQL[] {
  return [
    eq(cloud_agent_worktrees.kilo_user_id, scope.userId),
    scope.organizationId === null
      ? isNull(cloud_agent_worktrees.organization_id)
      : (and(
          eq(cloud_agent_worktrees.organization_id, scope.organizationId),
          // PostgreSQL stays the authority on live organization membership.
          activeOrganizationAccessSql(cloud_agent_worktrees.organization_id, scope.userId) as SQL
        ) as SQL),
    isNull(cloud_agent_worktrees.deletion_started_at),
    isNull(cloud_agent_worktrees.deletion_completed_at),
  ];
}

/** SQL scope for the live `cloud_agent_worktrees` row being read or mutated. */
export function liveWorkspaceScopeSql(scope: WorkspaceScope): SQL {
  return and(...workspaceScopeConditions(scope)) as SQL;
}

/**
 * SQL scope for a `cli_sessions_v2` row: exact owner and tenant plus live organization access for
 * organization-scoped reads. This mirrors the workspace registry's scope rules so legacy fallback
 * queries enforce the same boundaries as manifest queries.
 */
export function legacySessionScopeSql(scope: WorkspaceScope): SQL {
  const organization =
    scope.organizationId === null
      ? isNull(cli_sessions_v2.organization_id)
      : and(
          eq(cli_sessions_v2.organization_id, scope.organizationId),
          activeOrganizationAccessSql(cli_sessions_v2.organization_id, scope.userId)
        );
  return and(eq(cli_sessions_v2.kilo_user_id, scope.userId), organization) as SQL;
}

/**
 * The retired `cli_sessions_v2` row's workspace belongs to the same owner and tenant and is not
 * being deleted. Manifest lookups skip deleting workspaces, so legacy fallbacks must as well; a
 * foreign workspace must never make a legacy row look live.
 */
export function legacySessionWorkspaceIsLiveSql(): SQL {
  return sql`not exists (
    select 1 from ${cloud_agent_worktrees}
    where ${cloud_agent_worktrees.worktree_id} = ${cli_sessions_v2.cloud_agent_worktree_id}
      and (
        ${cloud_agent_worktrees.kilo_user_id} is distinct from ${cli_sessions_v2.kilo_user_id}
        or ${cloud_agent_worktrees.organization_id} is distinct from ${cli_sessions_v2.organization_id}
        or ${cloud_agent_worktrees.deletion_started_at} is not null
        or ${cloud_agent_worktrees.deletion_completed_at} is not null
      )
  )`;
}

/**
 * Root chat session ids of the current workspace row, combining canonical manifest membership with
 * live legacy rows the backfill has not reached. Manifest entries win when both exist.
 */
export function workspaceRootChatSessionIdsSql(scope: WorkspaceScope): SQL<string[]> {
  const manifestMembers = sql`select entry->>'sessionId' as session_id,
      nullif(entry->>'createdAt', '') as created_at
    from jsonb_array_elements(
      case
        when jsonb_typeof(${cloud_agent_worktrees.session_manifest}) = 'array'
          then ${cloud_agent_worktrees.session_manifest}
        else '[]'::jsonb
      end
    ) as entry
    where jsonb_typeof(entry->'sessionId') = 'string'`;
  const legacyMembers = sql`select ${cli_sessions_v2.session_id} as session_id,
      to_char(
        ${cli_sessions_v2.created_at} at time zone 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
      ) as created_at
    from ${cli_sessions_v2}
    where ${legacySessionScopeSql(scope)}
      and ${cli_sessions_v2.cloud_agent_worktree_id} = ${cloud_agent_worktrees.worktree_id}
      and ${cli_sessions_v2.parent_session_id} is null
      and not ${manifestContainsSessionValue('sessionId', sql`${cli_sessions_v2.session_id}`)}`;
  return sql<string[]>`array(
    select session_id from lateral (${manifestMembers} union all ${legacyMembers}) as members
    where not (session_id = any(${cloud_agent_worktrees.closed_session_ids}))
    order by array_position(${cloud_agent_worktrees.tab_order}, session_id) nulls last,
      created_at nulls last, session_id
  )`;
}
