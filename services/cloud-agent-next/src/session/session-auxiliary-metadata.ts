import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import { createSessionAssociatedPr, selectSessionAssociatedPrColumns } from '@kilocode/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { formatAssociatedPr } from '@kilocode/app-shared/cloud-agent';
import type { GetSessionResponse } from '../router/schemas.js';

type AssociatedPr = NonNullable<GetSessionResponse['associatedPr']>;

// Uses the shared tenant-scoped lateral query with the Worker's single outer
// join to the live worktree and specialized creator-tenant ownership.

export async function getSessionAuxiliaryMetadata(
  db: Pick<WorkerDb, 'select'>,
  input: {
    userId: string;
    cloudAgentSessionId: string;
    kiloSessionId: string;
    organizationId: string | null;
  }
): Promise<{
  createdOnPlatform: string;
  profileId: string | null;
  parentSessionId: string | null;
  cloudAgentSessionScopeId: string | null;
  associatedPr: AssociatedPr | null;
} | null> {
  const sessionAssociatedPr = createSessionAssociatedPr({
    workspaceMatch: 'joined',
    tenant: input.organizationId === null ? 'user' : 'organization',
  });
  const [row] = await db
    .select({
      createdOnPlatform: cli_sessions_v2.created_on_platform,
      profileId: cli_sessions_v2.profile_id,
      parentSessionId: cli_sessions_v2.parent_session_id,
      cloudAgentSessionScopeId: cli_sessions_v2.cloud_agent_session_scope_id,
      session: {
        platform: cli_sessions_v2.platform,
        pr_url: cli_sessions_v2.pr_url,
        pr_number: cli_sessions_v2.pr_number,
        pr_link_verified_at: cli_sessions_v2.pr_link_verified_at,
        updated_at: cli_sessions_v2.updated_at,
        git_url: cli_sessions_v2.git_url,
      },
      ...selectSessionAssociatedPrColumns(sessionAssociatedPr),
    })
    .from(cli_sessions_v2)
    .leftJoin(
      cloud_agent_worktrees,
      and(
        eq(cloud_agent_worktrees.worktree_id, cli_sessions_v2.cloud_agent_worktree_id),
        isNull(cloud_agent_worktrees.deletion_started_at)
      )
    )
    .leftJoinLateral(sessionAssociatedPr, sql`true`)
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, input.userId),
        eq(cli_sessions_v2.session_id, input.kiloSessionId),
        eq(cli_sessions_v2.cloud_agent_session_id, input.cloudAgentSessionId),
        input.organizationId === null
          ? isNull(cli_sessions_v2.organization_id)
          : eq(cli_sessions_v2.organization_id, input.organizationId)
      )
    )
    .limit(1);

  return row
    ? {
        createdOnPlatform: row.createdOnPlatform,
        profileId: row.profileId,
        parentSessionId: row.parentSessionId,
        cloudAgentSessionScopeId: row.cloudAgentSessionScopeId,
        associatedPr: formatAssociatedPr(row.session, row, { normalizeCacheTimestamp: true }),
      }
    : null;
}
