import type { WorkerDb } from '@kilocode/db/client';
import {
  cloudAgentSessionIdSchema,
  worktreeSessionManifestEntrySchema,
} from '@kilocode/session-ingest-contracts';
import {
  cli_session_retirements,
  cli_sessions_v2,
  cloud_agent_worktrees,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { and, asc, eq, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import {
  activeOrganizationAccessSql,
  activeOrganizationJoinCondition,
  organizationMembershipJoinCondition,
  parentOrganizationJoinCondition,
  parentOrganizationMembershipJoinCondition,
  parentOrganizationsTable,
  parentOrganizationMembershipsTable,
  personalOrInheritedOrganizationCondition,
} from './organization-membership';

/**
 * Cloud Agent session access, resolved from the workspace registry.
 *
 * A hosted chat's identity lives in two places that already exist on every supported deployment:
 * `cloud_agent_worktrees` names the workspace, its owner and its tenant, and its
 * `session_manifest` names every member chat with both the Kilo session id and the Cloud Agent
 * runtime id. Postgres remains the authority on live organization membership. The retired
 * `cli_sessions_v2` row is consulted only for a session no manifest carries: a child session, or a
 * chat whose workspace row predates the registry.
 */

export type AccessibleSession = {
  kiloSessionId: string;
  organizationId: string | null;
};

export type AccessibleKiloSession = AccessibleSession & {
  cloudAgentSessionScopeId: string | null;
};

/** Established name used by Cloud Agent consumers. */
export type AccessibleCloudAgentSession = AccessibleSession;

/** The chat plus the exact workspace its registration row or manifest membership names. */
export type AccessibleCloudAgentSessionWorktree = AccessibleSession & {
  worktreeId: string | null;
};

/** A resolved session row; the worktree id is internal until a caller asks for the binding. */
type AccessibleSessionRow = AccessibleKiloSession & { worktreeId: string | null };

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

/** One manifest member: the Kilo session id and the Cloud Agent runtime id it was created with. */
export type ManifestMember = {
  sessionId: string;
  cloudAgentSessionId: string;
};

type ManifestWorkspaceRow = {
  worktree_id: string;
  kilo_user_id: string;
  organization_id: string | null;
  deletion_started_at: string | null;
  session_manifest: unknown;
};

function manifestMembers(value: unknown): ManifestMember[] {
  // Parse entry by entry: a chat created before the runtime-id shape existed keeps an id the
  // strict entry schema rejects, and one such entry must not void the whole membership. A caller
  // that finds no matching member falls through to the retired row, as the schema-miss branches do.
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    const parsed = worktreeSessionManifestEntrySchema.safeParse(entry);
    return parsed.success
      ? [{ sessionId: parsed.data.sessionId, cloudAgentSessionId: parsed.data.cloudAgentSessionId }]
      : [];
  });
}

function manifestContains(
  column: typeof cloud_agent_worktrees.session_manifest,
  key: string,
  value: string
): SQL {
  return sql`EXISTS (
    SELECT 1 FROM jsonb_array_elements(${column}) AS entry
    WHERE entry->>${key} = ${value}
  )`;
}

/** The worktree scope a membership check applies to: personal or one live organization. */
function organizationScope(
  organizationIdColumn: typeof cloud_agent_worktrees.organization_id,
  kiloUserId: string,
  expectedOrganizationId: string | null | undefined
): SQL {
  if (expectedOrganizationId === null) return assertSql(isNull(organizationIdColumn));
  if (expectedOrganizationId !== undefined) {
    // `activeOrganizationAccessSql` is self-contained: it carries its own EXISTS joins, so it
    // works on a query that joins no membership table. The joined-form predicate cannot.
    return assertSql(
      and(
        eq(organizationIdColumn, expectedOrganizationId),
        activeOrganizationAccessSql(organizationIdColumn, kiloUserId)
      )
    );
  }
  return assertSql(
    or(isNull(organizationIdColumn), activeOrganizationAccessSql(organizationIdColumn, kiloUserId))
  );
}

function assertSql(value: SQL | undefined): SQL {
  if (value === undefined) throw new Error('An access condition must not be undefined');
  return value;
}

/** Reads the workspace whose manifest names the session, staying inside the caller's scope. */
async function readManifestWorkspaceForCloudAgentSession(
  db: SessionAccessDb,
  query: { kiloUserId: string; cloudAgentSessionId: string; expectedOrganizationId?: string | null }
): Promise<ManifestWorkspaceRow | null> {
  const [row] = await db
    .select({
      worktree_id: cloud_agent_worktrees.worktree_id,
      kilo_user_id: cloud_agent_worktrees.kilo_user_id,
      organization_id: cloud_agent_worktrees.organization_id,
      deletion_started_at: cloud_agent_worktrees.deletion_started_at,
      session_manifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.kilo_user_id, query.kiloUserId),
        organizationScope(
          cloud_agent_worktrees.organization_id,
          query.kiloUserId,
          query.expectedOrganizationId
        ),
        isNull(cloud_agent_worktrees.deletion_started_at),
        isNull(cloud_agent_worktrees.deletion_completed_at),
        manifestContains(
          cloud_agent_worktrees.session_manifest,
          'cloudAgentSessionId',
          query.cloudAgentSessionId
        )
      )
    )
    .limit(1);
  return row ?? null;
}

async function readManifestWorkspaceForKiloSession(
  db: SessionAccessDb,
  query: { kiloUserId: string; kiloSessionId: string; expectedOrganizationId?: string | null }
): Promise<ManifestWorkspaceRow | null> {
  const [row] = await db
    .select({
      worktree_id: cloud_agent_worktrees.worktree_id,
      kilo_user_id: cloud_agent_worktrees.kilo_user_id,
      organization_id: cloud_agent_worktrees.organization_id,
      deletion_started_at: cloud_agent_worktrees.deletion_started_at,
      session_manifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.kilo_user_id, query.kiloUserId),
        organizationScope(
          cloud_agent_worktrees.organization_id,
          query.kiloUserId,
          query.expectedOrganizationId
        ),
        isNull(cloud_agent_worktrees.deletion_started_at),
        isNull(cloud_agent_worktrees.deletion_completed_at),
        manifestContains(cloud_agent_worktrees.session_manifest, 'sessionId', query.kiloSessionId)
      )
    )
    .limit(1);
  return row ?? null;
}

/** The retired-row lookup, kept only for sessions no manifest carries. */
async function queryLegacyAccessibleSession(
  db: SessionAccessDb,
  query: AccessibleSessionQuery
): Promise<AccessibleSessionRow | null> {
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
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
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

/**
 * The chat plus the exact workspace that carries it, proven by one lookup: a manifest member
 * answers the workspace whose manifest names both ids, and a chat no manifest carries answers the
 * worktree its retired row records. A standalone chat answers a null worktree. A caller that must
 * bind a chat to one workspace compares this with the workspace it names, so a chat in another
 * workspace of the same owner is refused instead of being authorized by its owner alone.
 */
export async function queryAccessibleCloudAgentSessionWorktree(
  db: SessionAccessDb,
  query: AccessibleCloudAgentSessionQuery
): Promise<AccessibleCloudAgentSessionWorktree | null> {
  const session = await queryAccessibleSession(db, query);
  return session
    ? {
        kiloSessionId: session.kiloSessionId,
        organizationId: session.organizationId,
        worktreeId: session.worktreeId,
      }
    : null;
}

/**
 * True when the session must not be reopened from Session Sync alone: a retirement row already
 * names it, or a workspace whose deletion has started (or completed) still records it as a
 * member. The access query excludes those workspaces, so without this guard the still-live
 * summary would authorize a deleting workspace's stream.
 */
export async function queryRetiringHostedSession(
  db: SessionAccessDb,
  query: { kiloUserId: string; kiloSessionId: string; organizationId: string | null }
): Promise<boolean> {
  // A retirement row is written by the owner of the session. An organization session can be
  // read by any live member, so its deletion state is found by the session id alone; the session
  // id is globally unique and the caller has already proved tenant access.
  const retirementScope =
    query.organizationId === null
      ? and(
          eq(cli_session_retirements.kilo_user_id, query.kiloUserId),
          eq(cli_session_retirements.session_id, query.kiloSessionId)
        )
      : eq(cli_session_retirements.session_id, query.kiloSessionId);
  const [retirement] = await db
    .select({ sessionId: cli_session_retirements.session_id })
    .from(cli_session_retirements)
    .where(retirementScope)
    .limit(1);
  if (retirement !== undefined) return true;

  const workspaceScope =
    query.organizationId === null
      ? and(
          eq(cloud_agent_worktrees.kilo_user_id, query.kiloUserId),
          isNull(cloud_agent_worktrees.organization_id)
        )
      : eq(cloud_agent_worktrees.organization_id, query.organizationId);
  const [workspace] = await db
    .select({ worktreeId: cloud_agent_worktrees.worktree_id })
    .from(cloud_agent_worktrees)
    .where(
      and(
        workspaceScope,
        or(
          isNotNull(cloud_agent_worktrees.deletion_started_at),
          isNotNull(cloud_agent_worktrees.deletion_completed_at)
        ),
        or(
          manifestContains(
            cloud_agent_worktrees.session_manifest,
            'sessionId',
            query.kiloSessionId
          ),
          sql`${query.kiloSessionId} = ANY(${cloud_agent_worktrees.deleted_session_ids})`
        )
      )
    )
    .limit(1);
  return workspace !== undefined;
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
  const workspace = await readManifestWorkspaceForCloudAgentSession(db, {
    kiloUserId,
    cloudAgentSessionId,
    expectedOrganizationId: null,
  });
  if (workspace !== null) {
    const member = manifestMembers(workspace.session_manifest).find(
      entry => entry.cloudAgentSessionId === cloudAgentSessionId
    );
    if (member !== undefined) {
      return { kiloSessionId: member.sessionId, worktreeId: workspace.worktree_id };
    }
  }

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
  const workspace = await readManifestWorkspaceForCloudAgentSession(db, {
    kiloUserId: target.kiloUserId,
    cloudAgentSessionId: target.cloudAgentSessionId,
    expectedOrganizationId: target.organizationId,
  });
  if (workspace !== null && workspace.organization_id === target.organizationId) {
    const member = manifestMembers(workspace.session_manifest).find(
      entry => entry.cloudAgentSessionId === target.cloudAgentSessionId
    );
    if (member !== undefined) {
      return { kiloSessionId: member.sessionId, worktreeId: workspace.worktree_id };
    }
  }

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
  const [workspace] = await db
    .select({
      deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
      sessionManifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        // A manifest entry's runtime id is client-supplied when its chat is created, so another
        // owner's entry is a claim, not ownership evidence: only the caller's own workspace can
        // answer for this caller. The deterministic order keeps the answer stable when a runtime id
        // appears in more than one of the caller's manifests.
        eq(cloud_agent_worktrees.kilo_user_id, userId),
        organizationId === null
          ? isNull(cloud_agent_worktrees.organization_id)
          : eq(cloud_agent_worktrees.organization_id, organizationId),
        manifestContains(
          cloud_agent_worktrees.session_manifest,
          'cloudAgentSessionId',
          cloudAgentSessionId
        )
      )
    )
    .orderBy(asc(cloud_agent_worktrees.worktree_id))
    .limit(1);

  if (workspace !== undefined) {
    const member = manifestMembers(workspace.sessionManifest).find(
      entry => entry.cloudAgentSessionId === cloudAgentSessionId
    );
    // A manifest entry the strict shape rejects (an id created before that shape existed) does
    // not deny the chat: the retired row below is the remaining ownership evidence.
    if (member !== undefined) {
      return workspace.deletionStartedAt !== null ? 'not_found' : null;
    }
  }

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
  const session = await queryAccessibleSession(db, query);
  return session
    ? {
        kiloSessionId: session.kiloSessionId,
        organizationId: session.organizationId,
        cloudAgentSessionScopeId: session.cloudAgentSessionScopeId,
      }
    : null;
}

async function queryAccessibleSession(
  db: SessionAccessDb,
  query: AccessibleSessionQuery
): Promise<AccessibleSessionRow | null> {
  if ('cloudAgentSessionId' in query) {
    const workspace = await readManifestWorkspaceForCloudAgentSession(db, query);
    if (workspace !== null) {
      const member = manifestMembers(workspace.session_manifest).find(
        entry => entry.cloudAgentSessionId === query.cloudAgentSessionId
      );
      if (member !== undefined) {
        return {
          kiloSessionId: member.sessionId,
          organizationId: workspace.organization_id,
          cloudAgentSessionScopeId: query.cloudAgentSessionId,
          worktreeId: workspace.worktree_id,
        };
      }
    }
    return queryLegacyAccessibleSession(db, query);
  }

  // A child session is not a manifest member: the legacy row is the only place that records it.
  const workspace = await readManifestWorkspaceForKiloSession(db, query);
  if (workspace !== null) {
    const member = manifestMembers(workspace.session_manifest).find(
      entry => entry.sessionId === query.kiloSessionId
    );
    if (
      member !== undefined &&
      (query.expectedCloudAgentSessionScopeId === undefined ||
        query.expectedCloudAgentSessionScopeId === member.cloudAgentSessionId)
    ) {
      return {
        kiloSessionId: member.sessionId,
        organizationId: workspace.organization_id,
        cloudAgentSessionScopeId: member.cloudAgentSessionId,
        worktreeId: workspace.worktree_id,
      };
    }
  }
  return queryLegacyAccessibleSession(db, query);
}
