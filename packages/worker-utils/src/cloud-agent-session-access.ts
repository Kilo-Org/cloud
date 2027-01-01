import { isBlockedAccount } from '@kilocode/app-shared/auth';
import type { WorkerDb } from '@kilocode/db/client';
import {
  cloudAgentSessionIdSchema,
  worktreeSessionManifestEntrySchema,
} from '@kilocode/session-ingest-contracts';
import {
  cli_sessions_v2,
  cloud_agent_worktrees,
  kilocode_users,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { and, asc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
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

export type AccessibleCloudAgentSessionWithWorktree = AccessibleCloudAgentSession & {
  worktreeId: string | null;
};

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
  // JSONB containment so the partial GIN index on session_manifest serves the lookup. A manifest
  // that is empty or not an array does not contain the probe and evaluates to false.
  // PostgreSQL rejects lone UTF-16 surrogates and NUL escapes when casting to jsonb; no stored
  // manifest value can carry either, so such an id matches nothing instead of raising a DB error.
  if (!value.isWellFormed() || value.includes('\0')) return sql`false`;
  const probe = JSON.stringify([{ [key]: value }]);
  return sql`${column} @> ${probe}::jsonb`;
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

type ManifestSessionQuery = {
  kiloUserId: string;
  probeKey: string;
  probeValue: string;
  expectedOrganizationId?: string | null;
};

type LegacySessionQuery = {
  kiloUserId: string;
  sessionCondition: SQL;
  expectedOrganizationId?: string | null;
  expectedCloudAgentSessionScopeId?: string;
};

/** The shared ownership, live-workspace, scope, and manifest-containment predicates. */
function manifestSessionAccessCondition(query: ManifestSessionQuery): SQL {
  return assertSql(
    and(
      eq(cloud_agent_worktrees.kilo_user_id, query.kiloUserId),
      organizationScope(
        cloud_agent_worktrees.organization_id,
        query.kiloUserId,
        query.expectedOrganizationId
      ),
      isNull(cloud_agent_worktrees.deletion_started_at),
      isNull(cloud_agent_worktrees.deletion_completed_at),
      manifestContains(cloud_agent_worktrees.session_manifest, query.probeKey, query.probeValue)
    )
  );
}

/** The shared retired-row ownership, organization-scope, and live-workspace predicates. */
function legacySessionAccessCondition(query: LegacySessionQuery): SQL {
  return assertSql(
    and(
      eq(cli_sessions_v2.kilo_user_id, query.kiloUserId),
      query.sessionCondition,
      legacyOrganizationScope(query.expectedOrganizationId),
      legacyWorkspaceIsLive(),
      query.expectedCloudAgentSessionScopeId === undefined
        ? undefined
        : eq(cli_sessions_v2.cloud_agent_session_scope_id, query.expectedCloudAgentSessionScopeId)
    )
  );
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
      manifestSessionAccessCondition({
        kiloUserId: query.kiloUserId,
        expectedOrganizationId: query.expectedOrganizationId,
        probeKey: 'cloudAgentSessionId',
        probeValue: query.cloudAgentSessionId,
      })
    )
    .limit(1);
  return row ?? null;
}

/**
 * The retired row's workspace is not being deleted. The manifest lookups skip such a workspace,
 * so without this a deleted chat would become accessible again through its retired row.
 */
function legacyWorkspaceIsLive(): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM ${cloud_agent_worktrees}
    WHERE ${cloud_agent_worktrees.worktree_id} = ${cli_sessions_v2.cloud_agent_worktree_id}
      AND (${cloud_agent_worktrees.deletion_started_at} IS NOT NULL
        OR ${cloud_agent_worktrees.deletion_completed_at} IS NOT NULL)
  )`;
}

type SessionAccessRow = {
  sourcePriority: number;
  worktreeId: string | null;
  organizationId: string | null;
  sessionManifest: unknown;
  kiloSessionId: string | null;
  cloudAgentSessionScopeId: string | null;
};

type ResolvedSessionAccess = {
  kiloSessionId: string;
  organizationId: string | null;
  cloudAgentSessionScopeId: string | null;
  worktreeId: string | null;
};

/**
 * Resolves the manifest workspace and the retired row in one round trip. Each branch keeps its own
 * scope predicates and `LIMIT 1`, so a manifest hit and a retired row stay independent results.
 */
async function querySessionAccessRows(
  db: SessionAccessDb,
  query: AccessibleSessionQuery
): Promise<SessionAccessRow[]> {
  const { expectedOrganizationId } = query;
  const manifestProbe =
    'cloudAgentSessionId' in query
      ? { key: 'cloudAgentSessionId', value: query.cloudAgentSessionId }
      : { key: 'sessionId', value: query.kiloSessionId };
  const sessionCondition =
    'cloudAgentSessionId' in query
      ? eq(cli_sessions_v2.cloud_agent_session_id, query.cloudAgentSessionId)
      : eq(cli_sessions_v2.session_id, query.kiloSessionId);
  const expectedCloudAgentSessionScopeId =
    'expectedCloudAgentSessionScopeId' in query
      ? query.expectedCloudAgentSessionScopeId
      : undefined;

  const manifestWorkspace = db
    .select({
      sourcePriority: sql<number>`0`.as('source_priority'),
      worktreeId: sql<string | null>`${cloud_agent_worktrees.worktree_id}`.as('worktree_id'),
      organizationId: cloud_agent_worktrees.organization_id,
      sessionManifest: sql<unknown>`${cloud_agent_worktrees.session_manifest}`.as(
        'session_manifest'
      ),
      kiloSessionId: sql<string | null>`NULL::text`.as('kilo_session_id'),
      cloudAgentSessionScopeId: sql<string | null>`NULL::text`.as('cloud_agent_session_scope_id'),
    })
    .from(cloud_agent_worktrees)
    .where(
      manifestSessionAccessCondition({
        kiloUserId: query.kiloUserId,
        expectedOrganizationId,
        probeKey: manifestProbe.key,
        probeValue: manifestProbe.value,
      })
    )
    .limit(1);

  const legacySession = db
    .select({
      sourcePriority: sql<number>`1`.as('source_priority'),
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      organizationId: cli_sessions_v2.organization_id,
      sessionManifest: sql<unknown>`NULL::jsonb`.as('session_manifest'),
      kiloSessionId: cli_sessions_v2.session_id,
      cloudAgentSessionScopeId: cli_sessions_v2.cloud_agent_session_scope_id,
    })
    .from(cli_sessions_v2)
    .leftJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        kiloUserId: query.kiloUserId,
        organizationIdColumn: cli_sessions_v2.organization_id,
      })
    )
    .leftJoin(organizations, activeOrganizationJoinCondition(cli_sessions_v2.organization_id))
    .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .leftJoin(
      parentOrganizationMembershipsTable,
      parentOrganizationMembershipJoinCondition(query.kiloUserId)
    )
    .where(
      legacySessionAccessCondition({
        kiloUserId: query.kiloUserId,
        sessionCondition,
        expectedOrganizationId,
        expectedCloudAgentSessionScopeId,
      })
    )
    .limit(1);

  return manifestWorkspace.unionAll(legacySession);
}

async function resolveAccessibleSession(
  db: SessionAccessDb,
  query: AccessibleSessionQuery
): Promise<ResolvedSessionAccess | null> {
  const rows = await querySessionAccessRows(db, query);

  const manifestRow = rows.find(row => row.sourcePriority === 0);
  if (manifestRow !== undefined) {
    const members = manifestMembers(manifestRow.sessionManifest);
    if ('cloudAgentSessionId' in query) {
      const member = members.find(entry => entry.cloudAgentSessionId === query.cloudAgentSessionId);
      if (member !== undefined) {
        return {
          kiloSessionId: member.sessionId,
          organizationId: manifestRow.organizationId,
          cloudAgentSessionScopeId: query.cloudAgentSessionId,
          worktreeId: manifestRow.worktreeId,
        };
      }
    } else {
      const member = members.find(entry => entry.sessionId === query.kiloSessionId);
      if (
        member !== undefined &&
        (query.expectedCloudAgentSessionScopeId === undefined ||
          query.expectedCloudAgentSessionScopeId === member.cloudAgentSessionId)
      ) {
        return {
          kiloSessionId: member.sessionId,
          organizationId: manifestRow.organizationId,
          cloudAgentSessionScopeId: member.cloudAgentSessionId,
          worktreeId: manifestRow.worktreeId,
        };
      }
    }
  }

  const legacyRow = rows.find(row => row.sourcePriority === 1);
  if (legacyRow === undefined || legacyRow.kiloSessionId === null) return null;
  return {
    kiloSessionId: legacyRow.kiloSessionId,
    organizationId: legacyRow.organizationId,
    cloudAgentSessionScopeId: legacyRow.cloudAgentSessionScopeId,
    worktreeId: legacyRow.worktreeId,
  };
}

export async function queryAccessibleCloudAgentSessionWithWorktree(
  db: SessionAccessDb,
  query: AccessibleCloudAgentSessionQuery
): Promise<AccessibleCloudAgentSessionWithWorktree | null> {
  const session = await resolveAccessibleSession(db, query);
  return session
    ? {
        kiloSessionId: session.kiloSessionId,
        organizationId: session.organizationId,
        worktreeId: session.worktreeId,
      }
    : null;
}

export async function queryAccessibleCloudAgentSession(
  db: SessionAccessDb,
  query: AccessibleCloudAgentSessionQuery
): Promise<AccessibleCloudAgentSession | null> {
  const session = await queryAccessibleCloudAgentSessionWithWorktree(db, query);
  return session
    ? { kiloSessionId: session.kiloSessionId, organizationId: session.organizationId }
    : null;
}

export type AccessibleCloudAgentSessionAndAccount = {
  account: { blocked: boolean } | null;
  session: AccessibleCloudAgentSession | null;
};

type AccessibleSessionAndAccountRow = {
  source_priority: number;
  blocked_at: string | null;
  blocked_reason: string | null;
  worktree_id: string | null;
  organization_id: string | null;
  session_manifest: unknown;
  kilo_session_id: string | null;
  cloud_agent_session_scope_id: string | null;
};

/**
 * Resolves the account block state and the accessible Cloud Agent session in one UNION ALL
 * round trip: the account branch proves the user exists, the manifest branch resolves workspace
 * membership, and the legacy branch covers chats whose workspace predates the registry.
 */
export async function queryAccessibleCloudAgentSessionAndAccount(
  db: SessionAccessDb,
  query: AccessibleCloudAgentSessionQuery
): Promise<AccessibleCloudAgentSessionAndAccount> {
  const { expectedOrganizationId } = query;

  const accountBranch = db
    .select({
      source_priority: sql<number>`0`.as('source_priority'),
      blocked_at: sql<string | null>`${kilocode_users.blocked_at}`.as('blocked_at'),
      blocked_reason: sql<string | null>`${kilocode_users.blocked_reason}`.as('blocked_reason'),
      worktree_id: sql<string | null>`NULL::text`.as('worktree_id'),
      organization_id: sql<string | null>`NULL::uuid`.as('organization_id'),
      session_manifest: sql<unknown>`NULL::jsonb`.as('session_manifest'),
      kilo_session_id: sql<string | null>`NULL::text`.as('kilo_session_id'),
      cloud_agent_session_scope_id: sql<string | null>`NULL::text`.as(
        'cloud_agent_session_scope_id'
      ),
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, query.kiloUserId))
    .limit(1);

  const manifestBranch = db
    .select({
      source_priority: sql<number>`1`.as('source_priority'),
      blocked_at: sql<string | null>`NULL::timestamptz`.as('blocked_at'),
      blocked_reason: sql<string | null>`NULL::text`.as('blocked_reason'),
      worktree_id: cloud_agent_worktrees.worktree_id,
      organization_id: cloud_agent_worktrees.organization_id,
      session_manifest: sql<unknown>`${cloud_agent_worktrees.session_manifest}`.as(
        'session_manifest'
      ),
      kilo_session_id: sql<string | null>`NULL::text`.as('kilo_session_id'),
      cloud_agent_session_scope_id: sql<string | null>`NULL::text`.as(
        'cloud_agent_session_scope_id'
      ),
    })
    .from(cloud_agent_worktrees)
    .where(
      manifestSessionAccessCondition({
        kiloUserId: query.kiloUserId,
        expectedOrganizationId,
        probeKey: 'cloudAgentSessionId',
        probeValue: query.cloudAgentSessionId,
      })
    )
    .limit(1);

  const legacyBranch = db
    .select({
      source_priority: sql<number>`2`.as('source_priority'),
      blocked_at: sql<string | null>`NULL::timestamptz`.as('blocked_at'),
      blocked_reason: sql<string | null>`NULL::text`.as('blocked_reason'),
      worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
      organization_id: cli_sessions_v2.organization_id,
      session_manifest: sql<unknown>`NULL::jsonb`.as('session_manifest'),
      kilo_session_id: cli_sessions_v2.session_id,
      cloud_agent_session_scope_id: cli_sessions_v2.cloud_agent_session_scope_id,
    })
    .from(cli_sessions_v2)
    .leftJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        kiloUserId: query.kiloUserId,
        organizationIdColumn: cli_sessions_v2.organization_id,
      })
    )
    .leftJoin(organizations, activeOrganizationJoinCondition(cli_sessions_v2.organization_id))
    .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .leftJoin(
      parentOrganizationMembershipsTable,
      parentOrganizationMembershipJoinCondition(query.kiloUserId)
    )
    .where(
      legacySessionAccessCondition({
        kiloUserId: query.kiloUserId,
        sessionCondition: eq(cli_sessions_v2.cloud_agent_session_id, query.cloudAgentSessionId),
        expectedOrganizationId,
      })
    )
    .limit(1);

  const rows = (await accountBranch.unionAll(manifestBranch).unionAll(legacyBranch)) as
    | AccessibleSessionAndAccountRow[]
    | undefined;
  const resultRows = rows ?? [];
  const accountRow = resultRows.find(row => row.source_priority === 0);
  const manifestRow = resultRows.find(row => row.source_priority === 1);
  const legacyRow = resultRows.find(row => row.source_priority === 2);

  const account =
    accountRow === undefined
      ? null
      : {
          blocked: isBlockedAccount({
            blocked_at: accountRow.blocked_at,
            blocked_reason: accountRow.blocked_reason,
          }),
        };

  let session: AccessibleCloudAgentSession | null = null;
  if (manifestRow !== undefined) {
    const member = manifestMembers(manifestRow.session_manifest).find(
      entry => entry.cloudAgentSessionId === query.cloudAgentSessionId
    );
    if (member !== undefined) {
      session = { kiloSessionId: member.sessionId, organizationId: manifestRow.organization_id };
    }
  }
  if (session === null && legacyRow !== undefined && legacyRow.kilo_session_id !== null) {
    session = {
      kiloSessionId: legacyRow.kilo_session_id,
      organizationId: legacyRow.organization_id,
    };
  }

  return { account, session };
}

function organizationMatchesQuery(
  organizationId: string | null,
  query: AccessibleCloudAgentSessionQuery
): boolean {
  if (query.expectedOrganizationId === null) return organizationId === null;
  if (query.expectedOrganizationId !== undefined) {
    return organizationId === query.expectedOrganizationId;
  }
  return true;
}

function workspaceMatchesQuery(
  workspace: Pick<ManifestWorkspaceRow, 'kilo_user_id' | 'organization_id'>,
  query: AccessibleCloudAgentSessionQuery
): boolean {
  return (
    workspace.kilo_user_id === query.kiloUserId &&
    organizationMatchesQuery(workspace.organization_id, query)
  );
}

type SessionAccessQueryGroup = {
  kiloUserId: string;
  expectedOrganizationId: string | null | undefined;
  sessionIds: Set<string>;
};

/**
 * Groups queries that share the same owner and tenant so the per-owner and per-tenant access
 * predicates are emitted once per group, with only the session-id predicates combined.
 */
function groupSessionAccessQueries(
  queries: readonly AccessibleCloudAgentSessionQuery[]
): SessionAccessQueryGroup[] {
  const groups = new Map<string, SessionAccessQueryGroup>();
  for (const query of queries) {
    const organizationKey =
      query.expectedOrganizationId === undefined
        ? 'any'
        : query.expectedOrganizationId === null
          ? 'personal'
          : `organization:${query.expectedOrganizationId}`;
    const key = `${query.kiloUserId}\u0000${organizationKey}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        kiloUserId: query.kiloUserId,
        expectedOrganizationId: query.expectedOrganizationId,
        sessionIds: new Set(),
      };
      groups.set(key, group);
    }
    group.sessionIds.add(query.cloudAgentSessionId);
  }
  return [...groups.values()];
}

function legacyOrganizationScope(expectedOrganizationId: string | null | undefined): SQL {
  if (expectedOrganizationId === null) return assertSql(isNull(cli_sessions_v2.organization_id));
  if (expectedOrganizationId !== undefined) {
    return assertSql(
      and(
        eq(cli_sessions_v2.organization_id, expectedOrganizationId),
        personalOrInheritedOrganizationCondition(cli_sessions_v2.organization_id)
      )
    );
  }
  return assertSql(personalOrInheritedOrganizationCondition(cli_sessions_v2.organization_id));
}

/**
 * Resolves a batch of Cloud Agent session access queries on one database client: one manifest
 * query for every requested session, then one legacy fallback query only for the manifest misses.
 * The result array aligns with the input queries.
 */
export async function queryAccessibleCloudAgentSessions(
  db: SessionAccessDb,
  queries: readonly AccessibleCloudAgentSessionQuery[]
): Promise<Array<AccessibleCloudAgentSession | null>> {
  if (queries.length === 0) return [];

  const groups = groupSessionAccessQueries(queries);
  const manifestWorkspaces = await db
    .select({
      worktree_id: cloud_agent_worktrees.worktree_id,
      kilo_user_id: cloud_agent_worktrees.kilo_user_id,
      organization_id: cloud_agent_worktrees.organization_id,
      deletion_started_at: cloud_agent_worktrees.deletion_started_at,
      session_manifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(
      assertSql(
        or(
          ...groups.map(group =>
            assertSql(
              and(
                eq(cloud_agent_worktrees.kilo_user_id, group.kiloUserId),
                organizationScope(
                  cloud_agent_worktrees.organization_id,
                  group.kiloUserId,
                  group.expectedOrganizationId
                ),
                isNull(cloud_agent_worktrees.deletion_started_at),
                isNull(cloud_agent_worktrees.deletion_completed_at),
                assertSql(
                  or(
                    ...[...group.sessionIds].map(sessionId =>
                      manifestContains(
                        cloud_agent_worktrees.session_manifest,
                        'cloudAgentSessionId',
                        sessionId
                      )
                    )
                  )
                )
              )
            )
          )
        )
      )
    );

  const parsedWorkspaces = manifestWorkspaces.map(workspace => ({
    ...workspace,
    members: manifestMembers(workspace.session_manifest),
  }));
  const results: Array<AccessibleCloudAgentSession | null> = queries.map(() => null);
  const manifestMisses: Array<{ index: number; query: AccessibleCloudAgentSessionQuery }> = [];

  queries.forEach((query, index) => {
    const workspace = parsedWorkspaces.find(
      candidate =>
        workspaceMatchesQuery(candidate, query) &&
        candidate.members.some(member => member.cloudAgentSessionId === query.cloudAgentSessionId)
    );
    const member = workspace?.members.find(
      entry => entry.cloudAgentSessionId === query.cloudAgentSessionId
    );
    if (workspace !== undefined && member !== undefined) {
      results[index] = {
        kiloSessionId: member.sessionId,
        organizationId: workspace.organization_id,
      };
      return;
    }
    manifestMisses.push({ index, query });
  });

  if (manifestMisses.length === 0) return results;

  const legacyGroups = groupSessionAccessQueries(manifestMisses.map(({ query }) => query));
  const legacyRows = await db
    .select({
      kiloUserId: cli_sessions_v2.kilo_user_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      kiloSessionId: cli_sessions_v2.session_id,
      organizationId: cli_sessions_v2.organization_id,
    })
    .from(cli_sessions_v2)
    .leftJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        kiloUserId: cli_sessions_v2.kilo_user_id,
        organizationIdColumn: cli_sessions_v2.organization_id,
      })
    )
    .leftJoin(organizations, activeOrganizationJoinCondition(cli_sessions_v2.organization_id))
    .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .leftJoin(
      parentOrganizationMembershipsTable,
      parentOrganizationMembershipJoinCondition(cli_sessions_v2.kilo_user_id)
    )
    .where(
      and(
        legacyWorkspaceIsLive(),
        or(
          ...legacyGroups.map(group =>
            and(
              eq(cli_sessions_v2.kilo_user_id, group.kiloUserId),
              legacyOrganizationScope(group.expectedOrganizationId),
              inArray(cli_sessions_v2.cloud_agent_session_id, [...group.sessionIds])
            )
          )
        )
      )
    );

  for (const { index, query } of manifestMisses) {
    const row = legacyRows.find(
      candidate =>
        candidate.kiloUserId === query.kiloUserId &&
        candidate.cloudAgentSessionId === query.cloudAgentSessionId &&
        organizationMatchesQuery(candidate.organizationId, query)
    );
    if (row !== undefined) {
      results[index] = {
        kiloSessionId: row.kiloSessionId,
        organizationId: row.organizationId,
      };
    }
  }
  return results;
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

export type PersonalRuntimeControlAccountAndTarget = {
  account: { blocked: boolean } | null;
  target: { kiloSessionId: string; worktreeId: string | null } | null;
};

type PersonalRuntimeControlLookupRow = {
  source_priority: number;
  blocked_at: string | null;
  blocked_reason: string | null;
  kilo_session_id: string | null;
  session_manifest: unknown;
  worktree_id: string | null;
};

/**
 * Resolves the account block state and the personal runtime control target in one UNION ALL
 * round trip. The account branch proves the user exists, the manifest branch resolves workspace
 * membership, and the legacy branch covers chats whose workspace predates the registry.
 */
export async function queryPersonalRuntimeControlAccountAndTarget(
  db: SessionAccessDb,
  kiloUserId: string,
  cloudAgentSessionId: string
): Promise<PersonalRuntimeControlAccountAndTarget> {
  const canLookupTarget = cloudAgentSessionIdSchema.safeParse(cloudAgentSessionId).success;

  const accountBranch = db
    .select({
      source_priority: sql<number>`0`.as('source_priority'),
      blocked_at: sql<string | null>`${kilocode_users.blocked_at}`.as('blocked_at'),
      blocked_reason: sql<string | null>`${kilocode_users.blocked_reason}`.as('blocked_reason'),
      kilo_session_id: sql<string | null>`NULL::text`.as('kilo_session_id'),
      session_manifest: sql<unknown>`NULL::jsonb`.as('session_manifest'),
      worktree_id: sql<string | null>`NULL::text`.as('worktree_id'),
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, kiloUserId))
    .limit(1);

  const manifestBranch = db
    .select({
      source_priority: sql<number>`1`.as('source_priority'),
      blocked_at: sql<string | null>`NULL::timestamptz`.as('blocked_at'),
      blocked_reason: sql<string | null>`NULL::text`.as('blocked_reason'),
      kilo_session_id: sql<string | null>`NULL::text`.as('kilo_session_id'),
      session_manifest: sql<unknown>`${cloud_agent_worktrees.session_manifest}`.as(
        'session_manifest'
      ),
      worktree_id: cloud_agent_worktrees.worktree_id,
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        canLookupTarget ? undefined : sql`false`,
        eq(cloud_agent_worktrees.kilo_user_id, kiloUserId),
        isNull(cloud_agent_worktrees.organization_id),
        isNull(cloud_agent_worktrees.deletion_started_at),
        isNull(cloud_agent_worktrees.deletion_completed_at),
        manifestContains(
          cloud_agent_worktrees.session_manifest,
          'cloudAgentSessionId',
          cloudAgentSessionId
        )
      )
    )
    .limit(1);

  const legacyBranch = db
    .select({
      source_priority: sql<number>`2`.as('source_priority'),
      blocked_at: sql<string | null>`NULL::timestamptz`.as('blocked_at'),
      blocked_reason: sql<string | null>`NULL::text`.as('blocked_reason'),
      kilo_session_id: cli_sessions_v2.session_id,
      session_manifest: sql<unknown>`NULL::jsonb`.as('session_manifest'),
      worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
    })
    .from(cli_sessions_v2)
    .leftJoin(
      cloud_agent_worktrees,
      eq(cli_sessions_v2.cloud_agent_worktree_id, cloud_agent_worktrees.worktree_id)
    )
    .where(
      and(
        canLookupTarget ? undefined : sql`false`,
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

  const rows = (await accountBranch.unionAll(manifestBranch).unionAll(legacyBranch)) as
    | PersonalRuntimeControlLookupRow[]
    | undefined;
  const resultRows = rows ?? [];
  const accountRow = resultRows.find(row => row.source_priority === 0);
  const manifestRow = resultRows.find(row => row.source_priority === 1);
  const legacyRow = resultRows.find(row => row.source_priority === 2);

  let target: PersonalRuntimeControlAccountAndTarget['target'] = null;
  if (manifestRow !== undefined) {
    const member = manifestMembers(manifestRow.session_manifest).find(
      entry => entry.cloudAgentSessionId === cloudAgentSessionId
    );
    if (member !== undefined) {
      target = { kiloSessionId: member.sessionId, worktreeId: manifestRow.worktree_id };
    }
  }
  if (target === null && legacyRow !== undefined && legacyRow.kilo_session_id !== null) {
    target = { kiloSessionId: legacyRow.kilo_session_id, worktreeId: legacyRow.worktree_id };
  }

  return {
    account:
      accountRow === undefined
        ? null
        : {
            blocked: isBlockedAccount({
              blocked_at: accountRow.blocked_at,
              blocked_reason: accountRow.blocked_reason,
            }),
          },
    target,
  };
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
  return queryAccessibleSession(db, query);
}

async function queryAccessibleSession(
  db: SessionAccessDb,
  query: AccessibleSessionQuery
): Promise<AccessibleKiloSession | null> {
  const session = await resolveAccessibleSession(db, query);
  return session
    ? {
        kiloSessionId: session.kiloSessionId,
        organizationId: session.organizationId,
        cloudAgentSessionScopeId: session.cloudAgentSessionScopeId,
      }
    : null;
}
