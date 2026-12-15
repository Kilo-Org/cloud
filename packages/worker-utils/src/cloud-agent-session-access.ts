import type { WorkerDb } from '@kilocode/db/client';
import {
  cloudAgentSessionIdSchema,
  worktreeSessionManifestEntrySchema,
} from '@kilocode/session-ingest-contracts';
import {
  cli_session_retirements,
  cli_sessions_v2,
  cloud_agent_worktrees,
  operation_ledgers,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { and, asc, eq, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import {
  classifyLegacySessionEvidence,
  classifySessionSyncIdentityResponse,
  decideLegacyFallback,
  sameTenant,
  type HostedDescendantLineageProof,
  type HostedSessionIdentity,
  type HostedSessionLookupOutcome,
  type LegacyFallbackBasis,
  type LegacyFallbackDeniedReason,
  type LegacySessionRowView,
} from './hosted-session-identity';
import type {
  SessionIdentityLookupResponse,
  SessionSyncTenant,
} from './session-sync-internal-contract';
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
 * Cloud Agent session access, resolved from the workspace registry and Session Sync.
 *
 * `cloud_agent_worktrees` names a workspace, its owner and its tenant, and its `session_manifest`
 * names every workspace member with both the Kilo session id and the Cloud Agent runtime id.
 * Session Sync's creator-scoped identity index names standalone sessions with their exact tenant.
 * A descendant/subagent requires server-verified hosted lineage from the trusted control plane
 * (`verifyHostedDescendantLineage`), never a client-written session entity; the proof's root is
 * validated and its delete/retirement state checked before the descendant resolves. Postgres
 * remains the authority on live organization membership. A retired `cli_sessions_v2` row is
 * consulted only through the shared truth table in `hosted-session-identity`: confirmed local CLI
 * or independently confirmed historical rows only, and never after a deleted, retiring,
 * wrong-tenant, wrong-creator, revoked, conflicting or unavailable authoritative result.
 */

export type SessionSyncIdentityReadResult =
  | { ok: true; value: SessionIdentityLookupResponse }
  | { ok: false; status: number | null; code: string };

/** One creator-scoped Session Sync identity read, supplied by the caller's STS client. */
export type SessionSyncIdentityReader = (input: {
  userID: string;
  sessionID?: string;
  cloudAgentSessionId?: string;
  tenant?: SessionSyncTenant;
}) => Promise<SessionSyncIdentityReadResult>;

export type HostedSessionLookupQuery = {
  kiloUserId: string;
  kiloSessionId?: string;
  cloudAgentSessionId?: string;
  expectedCloudAgentSessionScopeId?: string;
  expectedOrganizationId?: string | null;
};

/**
 * Server-verified hosted descendant ancestry, supplied by the trusted control plane (for example
 * the Cloud Agent root SessionDO). A client-written Session Sync session entity is never proof.
 * `null` means the session has no hosted descendant lineage.
 */
export type HostedDescendantLineageVerifier = (input: {
  kiloUserId: string;
  kiloSessionId: string;
}) => Promise<
  { ok: true; lineage: HostedDescendantLineageProof | null } | { ok: false; reason: 'unavailable' }
>;

export type HostedSessionAccessResolution =
  | {
      status: 'resolved';
      identity: HostedSessionIdentity;
      source: 'worktree_manifest' | 'session_sync';
      /**
       * Present when a manifest-backed session has no Session Sync summary and the shared truth
       * table authorized an exact-match historical legacy row for metadata hydration.
       */
      legacyFallbackBasis?: LegacyFallbackBasis;
    }
  | {
      status: 'fallback';
      basis: LegacyFallbackBasis;
      session: AccessibleKiloSession;
      source: 'cli_sessions_v2';
    }
  | { status: 'denied'; reason: LegacyFallbackDeniedReason };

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

type LegacySessionCandidate = {
  session: AccessibleKiloSession;
  view: LegacySessionRowView;
};

/** The retired-row lookup, kept only for sessions no manifest carries or Session Sync knows. */
async function queryLegacySessionCandidate(
  db: SessionAccessDb,
  query: HostedSessionLookupQuery
): Promise<LegacySessionCandidate | null> {
  const identityConditions: SQL[] = [];
  if (query.kiloSessionId !== undefined) {
    identityConditions.push(eq(cli_sessions_v2.session_id, query.kiloSessionId));
  }
  if (query.cloudAgentSessionId !== undefined) {
    identityConditions.push(eq(cli_sessions_v2.cloud_agent_session_id, query.cloudAgentSessionId));
  }
  if (identityConditions.length === 0) return null;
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
    identityConditions.length === 1 ? identityConditions[0] : and(...identityConditions);

  const [row] = await db
    .select({
      kiloSessionId: cli_sessions_v2.session_id,
      kiloUserId: cli_sessions_v2.kilo_user_id,
      organizationId: cli_sessions_v2.organization_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      cloudAgentSessionScopeId: cli_sessions_v2.cloud_agent_session_scope_id,
      cloudAgentWorktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      parentSessionId: cli_sessions_v2.parent_session_id,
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
        query.expectedCloudAgentSessionScopeId !== undefined
          ? eq(cli_sessions_v2.cloud_agent_session_scope_id, query.expectedCloudAgentSessionScopeId)
          : undefined
      )
    )
    .limit(1);

  if (row === undefined) return null;
  return {
    session: {
      kiloSessionId: row.kiloSessionId,
      organizationId: row.organizationId,
      cloudAgentSessionScopeId: row.cloudAgentSessionScopeId,
    },
    view: {
      sessionId: row.kiloSessionId,
      kiloUserId: row.kiloUserId,
      organizationId: row.organizationId,
      cloudAgentSessionId: row.cloudAgentSessionId,
      cloudAgentSessionScopeId: row.cloudAgentSessionScopeId,
      cloudAgentWorktreeId: row.cloudAgentWorktreeId,
      parentSessionId: row.parentSessionId,
    },
  };
}

async function queryLegacyAccessibleSession(
  db: SessionAccessDb,
  query: AccessibleSessionQuery
): Promise<AccessibleKiloSession | null> {
  return (await queryLegacySessionCandidate(db, query))?.session ?? null;
}

/** The retired row may already be committed to deletion or cleanup in session-ingest. */
async function legacySessionRetirement(
  db: SessionAccessDb,
  query: { kiloUserId: string; kiloSessionId: string }
): Promise<boolean> {
  const [row] = await db
    .select({ sessionId: cli_session_retirements.session_id })
    .from(cli_session_retirements)
    .where(
      and(
        eq(cli_session_retirements.kilo_user_id, query.kiloUserId),
        eq(cli_session_retirements.session_id, query.kiloSessionId)
      )
    )
    .limit(1);
  return row !== undefined;
}

/**
 * True when the session must not be reopened from Session Sync or legacy fallback: a retirement
 * row owned by the creator names it, or a workspace whose deletion has started (or completed)
 * still records it as a member. The live-workspace lookup excludes those rows, so without this
 * guard the still-live legacy row or summary could authorize a deleting workspace's stream.
 */
export async function queryRetiringHostedSession(
  db: SessionAccessDb,
  query: { kiloUserId: string; kiloSessionId: string; organizationId?: string | null }
): Promise<boolean> {
  if (
    await legacySessionRetirement(db, {
      kiloUserId: query.kiloUserId,
      kiloSessionId: query.kiloSessionId,
    })
  ) {
    return true;
  }
  const tenantCondition =
    query.organizationId === undefined
      ? undefined
      : query.organizationId === null
        ? isNull(cloud_agent_worktrees.organization_id)
        : eq(cloud_agent_worktrees.organization_id, query.organizationId);
  const [workspace] = await db
    .select({ worktreeId: cloud_agent_worktrees.worktree_id })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.kilo_user_id, query.kiloUserId),
        tenantCondition,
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

async function retiringWorkspaceClaimsCloudAgentSession(
  db: SessionAccessDb,
  query: {
    kiloUserId: string;
    cloudAgentSessionId?: string;
    expectedOrganizationId?: string | null;
  }
): Promise<boolean> {
  if (query.cloudAgentSessionId === undefined) return false;
  const tenantCondition =
    query.expectedOrganizationId === undefined
      ? undefined
      : query.expectedOrganizationId === null
        ? isNull(cloud_agent_worktrees.organization_id)
        : eq(cloud_agent_worktrees.organization_id, query.expectedOrganizationId);
  const [workspace] = await db
    .select({ worktreeId: cloud_agent_worktrees.worktree_id })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.kilo_user_id, query.kiloUserId),
        tenantCondition,
        or(
          isNotNull(cloud_agent_worktrees.deletion_started_at),
          isNotNull(cloud_agent_worktrees.deletion_completed_at)
        ),
        manifestContains(
          cloud_agent_worktrees.session_manifest,
          'cloudAgentSessionId',
          query.cloudAgentSessionId
        )
      )
    )
    .limit(1);
  return workspace !== undefined;
}

/**
 * A committed single-chat or workspace delete records the exact hosted binding in the operation
 * ledger before its Session Sync tombstone settles. That record is authoritative even while the
 * creator index still answers `live`, so a resolver must check both identifiers against it before
 * returning any identity.
 */
async function hasCommittedHostedDelete(
  db: SessionAccessDb,
  kiloUserId: string,
  identifiers: { kiloSessionId?: string | null; cloudAgentSessionId?: string | null }
): Promise<boolean> {
  const bindingMatches: SQL[] = [];
  if (identifiers.kiloSessionId !== undefined && identifiers.kiloSessionId !== null) {
    bindingMatches.push(sql`binding->>'kiloSessionId' = ${identifiers.kiloSessionId}`);
  }
  if (identifiers.cloudAgentSessionId !== undefined && identifiers.cloudAgentSessionId !== null) {
    bindingMatches.push(sql`binding->>'cloudAgentSessionId' = ${identifiers.cloudAgentSessionId}`);
  }
  if (bindingMatches.length === 0) return false;
  const bindings = sql`CASE WHEN jsonb_typeof(${operation_ledgers.canonical_result}->'hostedBindings') = 'array' THEN ${operation_ledgers.canonical_result}->'hostedBindings' ELSE '[]'::jsonb END`;
  const [row] = await db
    .select({ id: operation_ledgers.id })
    .from(operation_ledgers)
    .where(
      and(
        eq(operation_ledgers.kilo_user_id, kiloUserId),
        eq(operation_ledgers.domain, 'session'),
        eq(operation_ledgers.intent, 'delete_hosted_session'),
        sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements(${bindings}) AS binding
          WHERE ${or(...bindingMatches)}
        )`
      )
    )
    .limit(1);
  return row !== undefined;
}

async function hasSessionOrganizationAccess(
  db: SessionAccessDb,
  kiloUserId: string,
  organizationId: string
): Promise<boolean> {
  const [row] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(
      and(
        eq(organizations.id, organizationId),
        activeOrganizationAccessSql(organizations.id, kiloUserId)
      )
    )
    .limit(1);
  return row !== undefined;
}

export async function queryAccessibleCloudAgentSession(
  db: SessionAccessDb,
  query: AccessibleCloudAgentSessionQuery
): Promise<AccessibleCloudAgentSession | null> {
  const workspace = await readManifestWorkspaceForCloudAgentSession(db, query);
  if (workspace !== null) {
    const member = manifestMembers(workspace.session_manifest).find(
      entry => entry.cloudAgentSessionId === query.cloudAgentSessionId
    );
    if (member !== undefined) {
      return { kiloSessionId: member.sessionId, organizationId: workspace.organization_id };
    }
  }
  const session = await queryLegacyAccessibleSession(db, query);
  return session
    ? { kiloSessionId: session.kiloSessionId, organizationId: session.organizationId }
    : null;
}

type HostedResolutionFailureStep =
  | 'manifest'
  | 'delete_ledger'
  | 'retirement'
  | 'session_sync'
  | 'membership'
  | 'descendant_lineage'
  | 'legacy_candidate'
  | 'legacy_retirement';

function logHostedResolutionFailure(
  step: HostedResolutionFailureStep,
  reason: 'lookup_failed' | 'unavailable'
): void {
  console.warn(
    JSON.stringify({
      event: 'hosted_session_access_resolution_failed',
      step,
      reason,
    })
  );
}

function expectedSessionTenant(query: HostedSessionLookupQuery): SessionSyncTenant | undefined {
  if (query.expectedOrganizationId === undefined) return undefined;
  return query.expectedOrganizationId === null
    ? { type: 'user', id: query.kiloUserId }
    : { type: 'organization', id: query.expectedOrganizationId };
}

function manifestIdentityFor(
  query: HostedSessionLookupQuery,
  workspace: ManifestWorkspaceRow,
  member: ManifestMember
): HostedSessionIdentity {
  return {
    kiloSessionId: member.sessionId,
    cloudAgentSessionId: member.cloudAgentSessionId,
    creatorUserId: query.kiloUserId,
    tenant:
      workspace.organization_id === null
        ? { type: 'user', id: query.kiloUserId }
        : { type: 'organization', id: workspace.organization_id },
    cloudAgentSessionScopeId: member.cloudAgentSessionId,
    lineage: { kind: 'workspace', worktreeId: workspace.worktree_id },
  };
}

/**
 * Resolves one manifest member for either or both identifiers. A pair that contradicts the
 * manifest is a conflict, never a silent pick of one identifier.
 */
async function readManifestIdentity(
  db: SessionAccessDb,
  query: HostedSessionLookupQuery
): Promise<HostedSessionIdentity | 'conflict' | null> {
  let byCloud: {
    workspace: ManifestWorkspaceRow;
    member: ManifestMember;
  } | null = null;
  if (query.cloudAgentSessionId !== undefined) {
    const workspace = await readManifestWorkspaceForCloudAgentSession(db, {
      kiloUserId: query.kiloUserId,
      cloudAgentSessionId: query.cloudAgentSessionId,
      ...(query.expectedOrganizationId === undefined
        ? {}
        : { expectedOrganizationId: query.expectedOrganizationId }),
    });
    const member =
      workspace === null
        ? undefined
        : manifestMembers(workspace.session_manifest).find(
            entry => entry.cloudAgentSessionId === query.cloudAgentSessionId
          );
    if (workspace !== null && member !== undefined) byCloud = { workspace, member };
  }
  let byKilo: {
    workspace: ManifestWorkspaceRow;
    member: ManifestMember;
  } | null = null;
  if (query.kiloSessionId !== undefined) {
    const workspace = await readManifestWorkspaceForKiloSession(db, {
      kiloUserId: query.kiloUserId,
      kiloSessionId: query.kiloSessionId,
      ...(query.expectedOrganizationId === undefined
        ? {}
        : { expectedOrganizationId: query.expectedOrganizationId }),
      ...(query.expectedCloudAgentSessionScopeId === undefined
        ? {}
        : { expectedCloudAgentSessionScopeId: query.expectedCloudAgentSessionScopeId }),
    });
    const member =
      workspace === null
        ? undefined
        : manifestMembers(workspace.session_manifest).find(
            entry => entry.sessionId === query.kiloSessionId
          );
    if (workspace !== null && member !== undefined) byKilo = { workspace, member };
  }
  if (byCloud !== null) {
    if (query.kiloSessionId !== undefined && byCloud.member.sessionId !== query.kiloSessionId) {
      return 'conflict';
    }
    if (
      query.expectedCloudAgentSessionScopeId !== undefined &&
      byCloud.member.cloudAgentSessionId !== query.expectedCloudAgentSessionScopeId
    ) {
      return 'conflict';
    }
    if (
      byKilo !== null &&
      (byKilo.workspace.worktree_id !== byCloud.workspace.worktree_id ||
        byKilo.member.cloudAgentSessionId !== byCloud.member.cloudAgentSessionId)
    ) {
      return 'conflict';
    }
    return manifestIdentityFor(query, byCloud.workspace, byCloud.member);
  }
  if (byKilo !== null) {
    if (
      query.cloudAgentSessionId !== undefined &&
      byKilo.member.cloudAgentSessionId !== query.cloudAgentSessionId
    ) {
      return 'conflict';
    }
    if (
      query.expectedCloudAgentSessionScopeId !== undefined &&
      byKilo.member.cloudAgentSessionId !== query.expectedCloudAgentSessionScopeId
    ) {
      return 'conflict';
    }
    return manifestIdentityFor(query, byKilo.workspace, byKilo.member);
  }
  return null;
}

function legacyMatchesIdentity(
  view: LegacySessionRowView,
  identity: HostedSessionIdentity
): boolean {
  if (
    view.sessionId !== identity.kiloSessionId ||
    view.cloudAgentSessionId !== identity.cloudAgentSessionId
  ) {
    return false;
  }
  return identity.tenant.type === 'organization'
    ? view.organizationId === identity.tenant.id
    : view.organizationId === null;
}

async function readSessionSyncOutcome(
  db: SessionAccessDb,
  query: HostedSessionLookupQuery,
  readSessionSync: SessionSyncIdentityReader,
  expectedTenant: SessionSyncTenant | undefined
): Promise<HostedSessionLookupOutcome> {
  const identifiers = {
    ...(query.kiloSessionId === undefined ? {} : { sessionID: query.kiloSessionId }),
    ...(query.cloudAgentSessionId === undefined
      ? {}
      : { cloudAgentSessionId: query.cloudAgentSessionId }),
  };
  if (Object.keys(identifiers).length === 0) return { kind: 'unknown' };
  let read: SessionSyncIdentityReadResult;
  try {
    read = await readSessionSync({
      userID: query.kiloUserId,
      ...identifiers,
      ...(expectedTenant === undefined ? {} : { tenant: expectedTenant }),
    });
  } catch {
    logHostedResolutionFailure('session_sync', 'unavailable');
    return { kind: 'unavailable', reason: 'session_sync_error' };
  }
  if (!read.ok) {
    if (read.code === 'organization_access_denied') return { kind: 'wrong_tenant' };
    logHostedResolutionFailure('session_sync', 'unavailable');
    return { kind: 'unavailable', reason: read.code };
  }
  const outcome = classifySessionSyncIdentityResponse({
    response: read.value,
    expected: {
      creatorUserId: query.kiloUserId,
      ...(query.kiloSessionId === undefined ? {} : { sessionId: query.kiloSessionId }),
      ...(query.cloudAgentSessionId === undefined
        ? {}
        : { cloudAgentSessionId: query.cloudAgentSessionId }),
      ...(expectedTenant === undefined ? {} : { tenant: expectedTenant }),
    },
  });
  if (outcome.kind !== 'resolved') return outcome;
  const identity = outcome.identity;
  if (identity.tenant.type === 'user') {
    if (identity.tenant.id !== query.kiloUserId) return { kind: 'wrong_tenant' };
  } else {
    let allowed: boolean;
    try {
      allowed = await hasSessionOrganizationAccess(db, query.kiloUserId, identity.tenant.id);
    } catch {
      logHostedResolutionFailure('membership', 'lookup_failed');
      return { kind: 'unavailable', reason: 'membership_unavailable' };
    }
    if (!allowed) return { kind: 'revoked' };
  }
  if (
    query.expectedCloudAgentSessionScopeId !== undefined &&
    identity.cloudAgentSessionId !== null &&
    identity.cloudAgentSessionId !== query.expectedCloudAgentSessionScopeId
  ) {
    return { kind: 'conflict', reason: 'identifier_pair_mismatch' };
  }
  return outcome;
}

/**
 * Strict hosted-session access resolution for migrated readers.
 *
 * Order: committed delete ledger and live workspace manifest, then the retirement journal, then
 * the creator-scoped Session Sync identity index, then the shared legacy fallback decision. A
 * Session Sync failure or a denied outcome never falls back. Standalone roots answer from Session
 * Sync without a workspace row. A cloud-less record has unknown lineage: without
 * `verifyHostedDescendantLineage` it is denied as `unknown_lineage` and never falls back; a null
 * proof confirms a local CLI session only for an unscoped read. A descendant proof's root is
 * validated as a live hosted chat in the same creator and tenant, its committed delete and
 * retirement state is checked, and a requested upload scope must equal the verified root Cloud
 * Agent id. Client-written session entity parent fields are never used as proof.
 * `legacyHistoricalEvidence` must come from an independent
 * durable record confirming a historical hosted row; a manifest-backed historical row with an
 * absent Session Sync summary may then use an exact-match legacy row, while an unavailable
 * Session Sync result still denies access.
 */
export async function resolveHostedSessionAccess(
  db: SessionAccessDb,
  query: HostedSessionLookupQuery,
  readSessionSync: SessionSyncIdentityReader,
  options: {
    legacyHistoricalEvidence?: boolean;
    verifyHostedDescendantLineage?: HostedDescendantLineageVerifier;
  } = {}
): Promise<HostedSessionAccessResolution> {
  if (query.kiloSessionId === undefined && query.cloudAgentSessionId === undefined) {
    return { status: 'denied', reason: 'unknown_without_historical_evidence' };
  }
  const expectedTenant = expectedSessionTenant(query);
  const queryIdentifiers = {
    ...(query.kiloSessionId === undefined ? {} : { kiloSessionId: query.kiloSessionId }),
    ...(query.cloudAgentSessionId === undefined
      ? {}
      : { cloudAgentSessionId: query.cloudAgentSessionId }),
  };
  try {
    if (await hasCommittedHostedDelete(db, query.kiloUserId, queryIdentifiers)) {
      return { status: 'denied', reason: 'deleted' };
    }
  } catch {
    logHostedResolutionFailure('delete_ledger', 'lookup_failed');
    return { status: 'denied', reason: 'unavailable' };
  }

  let manifestIdentity: HostedSessionIdentity | 'conflict' | null;
  try {
    manifestIdentity = await readManifestIdentity(db, query);
  } catch {
    logHostedResolutionFailure('manifest', 'lookup_failed');
    return { status: 'denied', reason: 'unavailable' };
  }
  if (manifestIdentity === 'conflict') {
    return { status: 'denied', reason: 'conflict' };
  }
  if (manifestIdentity !== null) {
    try {
      if (
        await hasCommittedHostedDelete(db, query.kiloUserId, {
          kiloSessionId: manifestIdentity.kiloSessionId,
          cloudAgentSessionId: manifestIdentity.cloudAgentSessionId,
        })
      ) {
        return { status: 'denied', reason: 'deleted' };
      }
    } catch {
      logHostedResolutionFailure('delete_ledger', 'lookup_failed');
      return { status: 'denied', reason: 'unavailable' };
    }
    try {
      if (
        await legacySessionRetirement(db, {
          kiloUserId: query.kiloUserId,
          kiloSessionId: manifestIdentity.kiloSessionId,
        })
      ) {
        return { status: 'denied', reason: 'retiring' };
      }
    } catch {
      logHostedResolutionFailure('retirement', 'lookup_failed');
      return { status: 'denied', reason: 'unavailable' };
    }
    let syncOutcome: HostedSessionLookupOutcome;
    try {
      syncOutcome = await readSessionSyncOutcome(db, query, readSessionSync, expectedTenant);
    } catch {
      logHostedResolutionFailure('session_sync', 'unavailable');
      return { status: 'denied', reason: 'unavailable' };
    }
    if (syncOutcome.kind === 'resolved') {
      const sync = syncOutcome.identity;
      if (
        sync.kiloSessionId !== manifestIdentity.kiloSessionId ||
        sync.cloudAgentSessionId !== manifestIdentity.cloudAgentSessionId ||
        !sameTenant(sync.tenant, manifestIdentity.tenant)
      ) {
        return { status: 'denied', reason: 'conflict' };
      }
      return {
        status: 'resolved',
        identity: { ...manifestIdentity, summary: sync.summary },
        source: 'worktree_manifest',
      };
    }
    if (syncOutcome.kind !== 'unknown') {
      return { status: 'denied', reason: syncOutcome.kind };
    }
    if (options.legacyHistoricalEvidence === true) {
      const manifestTenant = manifestIdentity.tenant;
      let candidate: LegacySessionCandidate | null;
      try {
        candidate = await queryLegacySessionCandidate(db, {
          kiloUserId: query.kiloUserId,
          kiloSessionId: manifestIdentity.kiloSessionId,
          ...(manifestIdentity.cloudAgentSessionId === null
            ? {}
            : { cloudAgentSessionId: manifestIdentity.cloudAgentSessionId }),
          expectedOrganizationId: manifestTenant.type === 'organization' ? manifestTenant.id : null,
        });
      } catch {
        logHostedResolutionFailure('legacy_candidate', 'lookup_failed');
        return { status: 'denied', reason: 'unavailable' };
      }
      if (candidate !== null && legacyMatchesIdentity(candidate.view, manifestIdentity)) {
        const decision = decideLegacyFallback(
          { kind: 'unknown' },
          classifyLegacySessionEvidence(candidate.view, { historicalEvidence: true })
        );
        if (decision.allow) {
          return {
            status: 'resolved',
            identity: manifestIdentity,
            source: 'worktree_manifest',
            legacyFallbackBasis: decision.basis,
          };
        }
      }
    }
    return { status: 'resolved', identity: manifestIdentity, source: 'worktree_manifest' };
  }

  try {
    if (
      query.kiloSessionId !== undefined &&
      (await queryRetiringHostedSession(db, {
        kiloUserId: query.kiloUserId,
        kiloSessionId: query.kiloSessionId,
        organizationId: query.expectedOrganizationId,
      }))
    ) {
      return { status: 'denied', reason: 'retiring' };
    }
    if (
      await retiringWorkspaceClaimsCloudAgentSession(db, {
        kiloUserId: query.kiloUserId,
        ...(query.cloudAgentSessionId === undefined
          ? {}
          : { cloudAgentSessionId: query.cloudAgentSessionId }),
        ...(query.expectedOrganizationId === undefined
          ? {}
          : { expectedOrganizationId: query.expectedOrganizationId }),
      })
    ) {
      return { status: 'denied', reason: 'retiring' };
    }
  } catch {
    logHostedResolutionFailure('retirement', 'lookup_failed');
    return { status: 'denied', reason: 'unavailable' };
  }

  let syncOutcome: HostedSessionLookupOutcome;
  try {
    syncOutcome = await readSessionSyncOutcome(db, query, readSessionSync, expectedTenant);
  } catch {
    logHostedResolutionFailure('session_sync', 'unavailable');
    return { status: 'denied', reason: 'unavailable' };
  }
  if (syncOutcome.kind === 'resolved') {
    let identity = syncOutcome.identity;
    const identityOrganizationId =
      identity.tenant.type === 'organization' ? identity.tenant.id : null;
    if (identity.cloudAgentSessionId === null) {
      const verifyLineage = options.verifyHostedDescendantLineage;
      if (verifyLineage === undefined) {
        return { status: 'denied', reason: 'unknown_lineage' };
      } else {
        let verified: Awaited<ReturnType<HostedDescendantLineageVerifier>>;
        try {
          verified = await verifyLineage({
            kiloUserId: query.kiloUserId,
            kiloSessionId: identity.kiloSessionId,
          });
        } catch {
          logHostedResolutionFailure('descendant_lineage', 'unavailable');
          return { status: 'denied', reason: 'unavailable' };
        }
        if (!verified.ok) {
          logHostedResolutionFailure('descendant_lineage', 'unavailable');
          return { status: 'denied', reason: 'unavailable' };
        }
        if (verified.lineage === null) {
          if (query.expectedCloudAgentSessionScopeId !== undefined) {
            return { status: 'denied', reason: 'conflict' };
          }
          identity = {
            ...identity,
            cloudAgentSessionScopeId: null,
            lineage: { kind: 'local_cli' },
          };
        } else {
          const proof = verified.lineage;
          if (
            proof.rootKiloSessionId === identity.kiloSessionId ||
            proof.rootKiloSessionId.length === 0 ||
            proof.rootCloudAgentSessionId.length === 0
          ) {
            return { status: 'denied', reason: 'conflict' };
          }
          if (
            query.expectedCloudAgentSessionScopeId !== undefined &&
            query.expectedCloudAgentSessionScopeId !== proof.rootCloudAgentSessionId
          ) {
            return { status: 'denied', reason: 'conflict' };
          }
          try {
            if (
              await hasCommittedHostedDelete(db, query.kiloUserId, {
                kiloSessionId: proof.rootKiloSessionId,
                cloudAgentSessionId: proof.rootCloudAgentSessionId,
              })
            ) {
              return { status: 'denied', reason: 'deleted' };
            }
          } catch {
            logHostedResolutionFailure('delete_ledger', 'lookup_failed');
            return { status: 'denied', reason: 'unavailable' };
          }
          let rootOutcome: HostedSessionLookupOutcome;
          try {
            rootOutcome = await readSessionSyncOutcome(
              db,
              {
                kiloUserId: query.kiloUserId,
                kiloSessionId: proof.rootKiloSessionId,
                cloudAgentSessionId: proof.rootCloudAgentSessionId,
                expectedOrganizationId: identityOrganizationId,
              },
              readSessionSync,
              identity.tenant
            );
          } catch {
            logHostedResolutionFailure('session_sync', 'unavailable');
            return { status: 'denied', reason: 'unavailable' };
          }
          if (rootOutcome.kind === 'resolved') {
            if (
              rootOutcome.identity.kiloSessionId !== proof.rootKiloSessionId ||
              rootOutcome.identity.cloudAgentSessionId !== proof.rootCloudAgentSessionId ||
              !sameTenant(rootOutcome.identity.tenant, identity.tenant)
            ) {
              return { status: 'denied', reason: 'conflict' };
            }
          } else if (rootOutcome.kind === 'unknown') {
            return { status: 'denied', reason: 'conflict' };
          } else {
            return { status: 'denied', reason: rootOutcome.kind };
          }
          try {
            if (
              await legacySessionRetirement(db, {
                kiloUserId: query.kiloUserId,
                kiloSessionId: proof.rootKiloSessionId,
              })
            ) {
              return { status: 'denied', reason: 'retiring' };
            }
            if (
              await queryRetiringHostedSession(db, {
                kiloUserId: query.kiloUserId,
                kiloSessionId: proof.rootKiloSessionId,
                organizationId: identityOrganizationId,
              })
            ) {
              return { status: 'denied', reason: 'retiring' };
            }
            if (
              await retiringWorkspaceClaimsCloudAgentSession(db, {
                kiloUserId: query.kiloUserId,
                cloudAgentSessionId: proof.rootCloudAgentSessionId,
                expectedOrganizationId: identityOrganizationId,
              })
            ) {
              return { status: 'denied', reason: 'retiring' };
            }
          } catch {
            logHostedResolutionFailure('retirement', 'lookup_failed');
            return { status: 'denied', reason: 'unavailable' };
          }
          identity = {
            ...identity,
            cloudAgentSessionId: null,
            cloudAgentSessionScopeId: proof.rootCloudAgentSessionId,
            lineage: {
              kind: 'descendant',
              rootKiloSessionId: proof.rootKiloSessionId,
              rootCloudAgentSessionId: proof.rootCloudAgentSessionId,
            },
          };
        }
      }
    }
    try {
      if (
        await hasCommittedHostedDelete(db, query.kiloUserId, {
          kiloSessionId: identity.kiloSessionId,
          ...(identity.cloudAgentSessionId === null
            ? {}
            : { cloudAgentSessionId: identity.cloudAgentSessionId }),
        })
      ) {
        return { status: 'denied', reason: 'deleted' };
      }
    } catch {
      logHostedResolutionFailure('delete_ledger', 'lookup_failed');
      return { status: 'denied', reason: 'unavailable' };
    }
    try {
      if (
        await queryRetiringHostedSession(db, {
          kiloUserId: query.kiloUserId,
          kiloSessionId: identity.kiloSessionId,
          organizationId: identityOrganizationId,
        })
      ) {
        return { status: 'denied', reason: 'retiring' };
      }
      if (
        await retiringWorkspaceClaimsCloudAgentSession(db, {
          kiloUserId: query.kiloUserId,
          ...(identity.cloudAgentSessionId === null
            ? {}
            : { cloudAgentSessionId: identity.cloudAgentSessionId }),
          ...(identityOrganizationId === null
            ? { expectedOrganizationId: null }
            : { expectedOrganizationId: identityOrganizationId }),
        })
      ) {
        return { status: 'denied', reason: 'retiring' };
      }
    } catch {
      logHostedResolutionFailure('retirement', 'lookup_failed');
      return { status: 'denied', reason: 'unavailable' };
    }
    return { status: 'resolved', identity, source: 'session_sync' };
  }
  if (syncOutcome.kind !== 'unknown') {
    return { status: 'denied', reason: syncOutcome.kind };
  }

  let candidate: LegacySessionCandidate | null;
  try {
    candidate = await queryLegacySessionCandidate(db, query);
  } catch {
    logHostedResolutionFailure('legacy_candidate', 'lookup_failed');
    return { status: 'denied', reason: 'unavailable' };
  }
  if (candidate !== null) {
    if (
      (query.kiloSessionId !== undefined && candidate.view.sessionId !== query.kiloSessionId) ||
      (query.cloudAgentSessionId !== undefined &&
        candidate.view.cloudAgentSessionId !== query.cloudAgentSessionId)
    ) {
      return { status: 'denied', reason: 'conflict' };
    }
    try {
      if (
        await hasCommittedHostedDelete(db, query.kiloUserId, {
          kiloSessionId: candidate.view.sessionId,
          ...(candidate.view.cloudAgentSessionId === null
            ? {}
            : { cloudAgentSessionId: candidate.view.cloudAgentSessionId }),
        })
      ) {
        return { status: 'denied', reason: 'deleted' };
      }
    } catch {
      logHostedResolutionFailure('delete_ledger', 'lookup_failed');
      return { status: 'denied', reason: 'unavailable' };
    }
    try {
      if (
        await legacySessionRetirement(db, {
          kiloUserId: query.kiloUserId,
          kiloSessionId: candidate.view.sessionId,
        })
      ) {
        return { status: 'denied', reason: 'retiring' };
      }
    } catch {
      logHostedResolutionFailure('legacy_retirement', 'lookup_failed');
      return { status: 'denied', reason: 'unavailable' };
    }
  }
  const evidence = classifyLegacySessionEvidence(candidate?.view ?? null, {
    historicalEvidence: options.legacyHistoricalEvidence === true,
  });
  const decision = decideLegacyFallback(syncOutcome, evidence);
  if (!decision.allow) return { status: 'denied', reason: decision.reason };
  if (candidate === null) {
    return { status: 'denied', reason: 'unknown_without_historical_evidence' };
  }
  return {
    status: 'fallback',
    basis: decision.basis,
    session: candidate.session,
    source: 'cli_sessions_v2',
  };
}

export type AdminSessionBinding =
  | {
      status: 'bound';
      creatorUserId: string;
      organizationId: string | null;
      worktreeId: string;
      kiloSessionId: string;
      cloudAgentSessionId: string;
    }
  | { status: 'retiring' }
  | { status: 'conflict' }
  | { status: 'none' };

/**
 * Admin reverse lookup by session identifier only.
 *
 * The admin caller supplies only the Kilo session id or Cloud Agent session id it has; it never
 * supplies a `(userId, orgId)` scope. The workspace manifest is the durable binding: it names the
 * owning creator, the tenant and both identifiers. Deletion/retiring workspaces fail closed, a
 * contradictory identifier pair is a conflict, and no binding is `none` (never an inferred owner).
 * The returned creator is the key for the creator-scoped Session Sync identity read.
 */
export async function lookupAdminSessionBinding(
  db: SessionAccessDb,
  query: { kiloSessionId?: string; cloudAgentSessionId?: string }
): Promise<AdminSessionBinding> {
  if (query.kiloSessionId === undefined && query.cloudAgentSessionId === undefined) {
    return { status: 'none' };
  }
  const conditions: SQL[] = [];
  if (query.kiloSessionId !== undefined) {
    conditions.push(
      manifestContains(cloud_agent_worktrees.session_manifest, 'sessionId', query.kiloSessionId),
      sql`${query.kiloSessionId} = ANY(${cloud_agent_worktrees.deleted_session_ids})`
    );
  }
  if (query.cloudAgentSessionId !== undefined) {
    conditions.push(
      manifestContains(
        cloud_agent_worktrees.session_manifest,
        'cloudAgentSessionId',
        query.cloudAgentSessionId
      )
    );
  }
  const identifierCondition = or(...conditions);
  const rows = await db
    .select({
      worktreeId: cloud_agent_worktrees.worktree_id,
      creatorUserId: cloud_agent_worktrees.kilo_user_id,
      organizationId: cloud_agent_worktrees.organization_id,
      deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
      deletionCompletedAt: cloud_agent_worktrees.deletion_completed_at,
      sessionManifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(identifierCondition)
    .limit(2);
  if (rows.length === 0) return { status: 'none' };
  if (rows.length > 1) return { status: 'conflict' };
  const row = rows[0];
  if (row === undefined) return { status: 'none' };
  if (row.deletionStartedAt !== null || row.deletionCompletedAt !== null) {
    return { status: 'retiring' };
  }
  const entries = manifestMembers(row.sessionManifest);
  if (query.kiloSessionId !== undefined && query.cloudAgentSessionId !== undefined) {
    const matched = entries.find(
      entry =>
        entry.sessionId === query.kiloSessionId &&
        entry.cloudAgentSessionId === query.cloudAgentSessionId
    );
    if (matched === undefined) return { status: 'conflict' };
    return {
      status: 'bound',
      creatorUserId: row.creatorUserId,
      organizationId: row.organizationId,
      worktreeId: row.worktreeId,
      kiloSessionId: matched.sessionId,
      cloudAgentSessionId: matched.cloudAgentSessionId,
    };
  }
  if (query.cloudAgentSessionId !== undefined) {
    const matches = entries.filter(
      entry => entry.cloudAgentSessionId === query.cloudAgentSessionId
    );
    if (matches.length !== 1) return { status: matches.length > 1 ? 'conflict' : 'none' };
    const matched = matches[0];
    if (matched === undefined) return { status: 'none' };
    return {
      status: 'bound',
      creatorUserId: row.creatorUserId,
      organizationId: row.organizationId,
      worktreeId: row.worktreeId,
      kiloSessionId: matched.sessionId,
      cloudAgentSessionId: matched.cloudAgentSessionId,
    };
  }
  const matches = entries.filter(entry => entry.sessionId === query.kiloSessionId);
  if (matches.length !== 1) return { status: matches.length > 1 ? 'conflict' : 'none' };
  const matched = matches[0];
  if (matched === undefined) return { status: 'none' };
  return {
    status: 'bound',
    creatorUserId: row.creatorUserId,
    organizationId: row.organizationId,
    worktreeId: row.worktreeId,
    kiloSessionId: matched.sessionId,
    cloudAgentSessionId: matched.cloudAgentSessionId,
  };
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
  return queryAccessibleSession(db, query);
}

async function queryAccessibleSession(
  db: SessionAccessDb,
  query: AccessibleSessionQuery
): Promise<AccessibleKiloSession | null> {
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
      };
    }
  }
  return queryLegacyAccessibleSession(db, query);
}
