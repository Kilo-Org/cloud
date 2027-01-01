import { stsBrokerProof, type StsBrokerEnv } from './secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { STS_SESSION_SYNC_SUMMARIES_READ } from '@kilocode/sts-contracts';
import { createSessionSyncInternalClient } from '@kilocode/worker-utils/session-sync-internal-client';
import {
  SESSION_SYNC_LIST_MAX_LIMIT,
  type SessionSyncTenant,
} from '@kilocode/worker-utils/session-sync-internal-contract';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import {
  cloudAgentWorktreeIdSchema,
  decodeCloudAgentRootSessionsCursor,
  encodeCloudAgentRootSessionsCursor,
  type CloudAgentRootSessionsPage,
  type CloudAgentRootSessionSummary,
} from '@kilocode/session-ingest-contracts';
import {
  cli_sessions_v2,
  cloud_agent_worktrees,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import {
  activeOrganizationAccessSql,
  organizationMembershipJoinCondition,
  parentOrganizationJoinCondition,
  parentOrganizationMembershipJoinCondition,
  parentOrganizationsTable,
  parentOrganizationMembershipsTable,
} from '@kilocode/worker-utils/organization-membership';
import { and, desc, eq, inArray, isNotNull, isNull, lt, notInArray, or, sql } from 'drizzle-orm';
import { isValidGitUrl, sanitizeGitUrl } from '@kilocode/worker-utils/git-url';
import { getPgDb } from './db/pg.js';
import { logger } from './logger.js';
import type { Env } from './types.js';

/**
 * The Cloud Agent root-session list, read from Session Sync's per-user summary index and the
 * workspace registry instead of the retired session row.
 *
 * A root session is a Cloud Agent session with a summary; its workspace, repository and branch come
 * from the workspace whose `session_manifest` names it. The cursor and page order keep the existing
 * `(updatedAt, sessionId)` contract.
 */

const SESSION_SYNC_ORIGIN = 'https://session-sync';
/** A bounded read: one list call follows the index pages up to this many rows. */
const ROOT_SESSION_ROW_CAP = 2_000;
const MAX_TITLE_CHARACTERS = 512;

type RootSessionEnv = Pick<Env, 'SESSION_SYNC' | 'STS' | 'HYPERDRIVE'> & StsBrokerEnv;

type RootSessionsParams = {
  userId: string;
  /** The tenant scope; `null` is personal and `undefined` every accessible tenant. */
  organizationId: string | null | undefined;
  limit?: number;
  cursor?: string;
  workspaceId?: string;
  /** Epoch milliseconds; only sessions updated at or after it are listed. */
  start?: number;
};

type WorkspacePlacement = {
  worktreeId: string;
  gitUrl: string | null;
  gitBranch: string | null;
};

function tenantOf(organizationId: string | null, userId: string): SessionSyncTenant {
  return organizationId === null
    ? { type: 'user', id: userId }
    : { type: 'organization', id: organizationId };
}

/** Every live organization the caller can reach; the bound tenant path never calls this. */
async function readAccessibleOrganizationIds(
  env: Pick<Env, 'HYPERDRIVE'>,
  userId: string
): Promise<string[]> {
  const rows = await getPgDb(env)
    .select({ id: organizations.id })
    .from(organizations)
    .leftJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        kiloUserId: userId,
        organizationIdColumn: organizations.id,
      })
    )
    .leftJoin(parentOrganizationsTable, parentOrganizationJoinCondition())
    .leftJoin(parentOrganizationMembershipsTable, parentOrganizationMembershipJoinCondition(userId))
    .where(
      and(
        isNull(organizations.deleted_at),
        or(isNotNull(organization_memberships.id), isNotNull(parentOrganizationMembershipsTable.id))
      )
    );
  return [...new Set(rows.map(row => row.id))];
}

/** A stored repository URL, kept only when it is a valid one the output contract accepts. */
function safeGitUrl(value: string | null): string | null {
  if (value === null || !isValidGitUrl(value)) return null;
  const sanitized = sanitizeGitUrl(value);
  return sanitized.length <= 2048 ? sanitized : null;
}

/** A stored branch, kept only when it fits the output contract and carries no control character. */
function safeGitBranch(value: string | null): string | null {
  if (value === null || value.length === 0 || value.length > 512) return null;
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint < 32 || codePoint === 127)) return null;
  }
  return value;
}

function logUnavailable(reason: string): void {
  logger
    .withFields({ logTag: 'session_sync_root_sessions', reason })
    .warn('Cloud Agent root sessions are unavailable');
}

async function readSummaries(
  env: RootSessionEnv,
  ctx: SecretsExecutionContext | undefined,
  params: RootSessionsParams
) {
  const binding = env.SESSION_SYNC;
  if (binding === undefined || env.STS === undefined) {
    logUnavailable('binding_missing');
    return null;
  }
  const read = await readStsToken(
    env.STS,
    {
      audience: STS_SESSION_SYNC_SUMMARIES_READ.audience,
      scope: STS_SESSION_SYNC_SUMMARIES_READ.scope,
    },
    ctx,
    { brokerProof: stsBrokerProof(env) }
  );
  if (read.kind !== 'token') {
    logUnavailable(read.reason);
    return null;
  }
  const client = createSessionSyncInternalClient({
    origin: SESSION_SYNC_ORIGIN,
    token: read.token,
    fetch: (input, init) => binding.fetch(input, init),
  });
  let tenants: SessionSyncTenant[];
  try {
    tenants =
      params.organizationId === undefined
        ? [
            tenantOf(null, params.userId),
            ...(await readAccessibleOrganizationIds(env, params.userId)).map(organizationId =>
              tenantOf(organizationId, params.userId)
            ),
          ]
        : [tenantOf(params.organizationId, params.userId)];
  } catch {
    logUnavailable('tenant_discovery_failed');
    return null;
  }
  // Session Sync orders its index by activity, while this list orders by summary `updatedAt`.
  // A rename or status change raises `updatedAt` without touching activity, so a bounded window
  // of the activity order can miss a recently updated old session. Read the full index (up to
  // the row cap) and let the post-query ordering below select the page.
  const summaries = [];
  for (const tenant of tenants) {
    let cursor: string | undefined;
    for (;;) {
      const page = await client.listSessionSummaries(params.userId, {
        version: 1,
        tenant,
        cloudAgentOnly: true,
        limit: SESSION_SYNC_LIST_MAX_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (!page.ok) {
        // A user can inherit a parent-organization role for a child organization that Session
        // Sync's direct-membership check refuses. That one tenant must not hide the personal index
        // and every other tenant: skip it with a fixed reason and keep the rest of the list.
        if (page.code === 'organization_access_denied' && tenant.type === 'organization') {
          logger
            .withFields({
              logTag: 'session_sync_root_sessions',
              reason: 'organization_access_denied',
            })
            .warn('A hosted root-session tenant is not readable');
          break;
        }
        logUnavailable(page.code);
        return null;
      }
      summaries.push(...page.value.summaries);
      // The cap covers every tenant together, so it also ends a list of many one-page tenants.
      if (summaries.length >= ROOT_SESSION_ROW_CAP) {
        logger
          .withFields({ logTag: 'session_sync_root_sessions', reason: 'row_cap' })
          .warn('Cloud Agent root sessions are truncated');
        return summaries;
      }
      if (page.value.nextCursor === null) break;
      cursor = page.value.nextCursor;
    }
  }
  return summaries;
}

/** The workspace of each listed session; the database returns no other manifest entry. */
async function readWorkspacePlacements(
  env: Pick<Env, 'HYPERDRIVE'>,
  params: RootSessionsParams,
  cloudAgentSessionIds: string[]
): Promise<Map<string, WorkspacePlacement>> {
  // A NUL character cannot be stored in PostgreSQL text, and an empty id matches no session.
  const sessionIds = cloudAgentSessionIds.filter(id => id.length > 0 && !id.includes('\u0000'));
  if (sessionIds.length === 0) return new Map();
  const entrySessionId = sql<string>`manifest_entry.value ->> 'cloudAgentSessionId'`;
  const manifest = cloud_agent_worktrees.session_manifest;
  // PostgreSQL raises on a manifest that is not an array; such a workspace lists no session.
  const entries = sql`CASE WHEN jsonb_typeof(${manifest}) = 'array' THEN ${manifest} ELSE '[]'::jsonb END`;
  // The containment probe lets PostgreSQL use the partial jsonb_path_ops GIN index on
  // session_manifest instead of expanding every live worktree manifest.
  const containmentPredicates = sessionIds.map(
    id => sql`${manifest} @> ${JSON.stringify([{ cloudAgentSessionId: id }])}::jsonb`
  );
  const containment = or(...containmentPredicates);
  const rows = await getPgDb(env)
    .select({
      cloudAgentSessionId: entrySessionId,
      worktreeId: cloud_agent_worktrees.worktree_id,
      gitUrl: cloud_agent_worktrees.git_url,
      gitBranch: cloud_agent_worktrees.git_branch,
    })
    .from(cloud_agent_worktrees)
    .innerJoin(
      sql`jsonb_array_elements(${entries}) AS manifest_entry(value)`,
      inArray(entrySessionId, sessionIds)
    )
    .where(
      and(
        eq(cloud_agent_worktrees.kilo_user_id, params.userId),
        containment,
        params.workspaceId === undefined
          ? undefined
          : eq(cloud_agent_worktrees.worktree_id, params.workspaceId),
        params.organizationId === undefined
          ? activeOrganizationAccessSql(cloud_agent_worktrees.organization_id, params.userId)
          : params.organizationId === null
            ? isNull(cloud_agent_worktrees.organization_id)
            : and(
                eq(cloud_agent_worktrees.organization_id, params.organizationId),
                activeOrganizationAccessSql(cloud_agent_worktrees.organization_id, params.userId)
              ),
        isNull(cloud_agent_worktrees.deletion_started_at),
        isNull(cloud_agent_worktrees.deletion_completed_at)
      )
    );
  const placements = new Map<string, WorkspacePlacement>();
  for (const { cloudAgentSessionId, ...placement } of rows) {
    placements.set(cloudAgentSessionId, placement);
  }
  return placements;
}

type LegacyRootSession = {
  sessionId: string;
  cloudAgentSessionId: string;
  worktreeId: string | null;
  organizationId: string | null;
  title: string | null;
  profileId: string | null;
  gitUrl: string | null;
  gitBranch: string | null;
  createdOnPlatform: string;
  createdAt: string;
  updatedAt: string;
};

const legacyRootColumns = {
  sessionId: cli_sessions_v2.session_id,
  cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
  worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
  organizationId: cli_sessions_v2.organization_id,
  title: cli_sessions_v2.title,
  profileId: cli_sessions_v2.profile_id,
  gitUrl: cli_sessions_v2.git_url,
  gitBranch: cli_sessions_v2.git_branch,
  createdOnPlatform: cli_sessions_v2.created_on_platform,
  createdAt: cli_sessions_v2.created_at,
  updatedAt: cli_sessions_v2.updated_at,
};

function legacyRootConditions(params: RootSessionsParams): ReturnType<typeof and> {
  return and(
    eq(cli_sessions_v2.kilo_user_id, params.userId),
    isNotNull(cli_sessions_v2.cloud_agent_session_id),
    isNull(cli_sessions_v2.parent_session_id),
    params.organizationId === undefined
      ? activeOrganizationAccessSql(cli_sessions_v2.organization_id, params.userId)
      : params.organizationId === null
        ? isNull(cli_sessions_v2.organization_id)
        : and(
            eq(cli_sessions_v2.organization_id, params.organizationId),
            activeOrganizationAccessSql(cli_sessions_v2.organization_id, params.userId)
          ),
    // A standalone root has no workspace to guard. A root attached to a workspace stays
    // visible only while that workspace is the same owner and tenant and is not being
    // deleted, so a deletion in progress removes its chats from the root list too.
    or(
      isNull(cli_sessions_v2.cloud_agent_worktree_id),
      and(
        isNotNull(cloud_agent_worktrees.worktree_id),
        isNull(cloud_agent_worktrees.deletion_started_at),
        isNull(cloud_agent_worktrees.deletion_completed_at)
      )
    )
  );
}

const legacyRootWorkspaceJoin = () =>
  and(
    eq(cli_sessions_v2.cloud_agent_worktree_id, cloud_agent_worktrees.worktree_id),
    eq(cli_sessions_v2.kilo_user_id, cloud_agent_worktrees.kilo_user_id),
    sql`${cli_sessions_v2.organization_id} IS NOT DISTINCT FROM ${cloud_agent_worktrees.organization_id}`
  );

function legacyRootMap(
  rows: Array<{
    sessionId: string;
    cloudAgentSessionId: string | null;
    worktreeId: string | null;
    organizationId: string | null;
    title: string | null;
    profileId: string | null;
    gitUrl: string | null;
    gitBranch: string | null;
    createdOnPlatform: string;
    createdAt: string;
    updatedAt: string;
  }>
): Map<string, LegacyRootSession> {
  return new Map(
    rows.flatMap(row =>
      row.cloudAgentSessionId === null
        ? []
        : [
            [
              row.sessionId,
              {
                sessionId: row.sessionId,
                cloudAgentSessionId: row.cloudAgentSessionId,
                worktreeId: row.worktreeId,
                organizationId: row.organizationId,
                title: row.title,
                profileId: row.profileId,
                gitUrl: row.gitUrl,
                gitBranch: row.gitBranch,
                createdOnPlatform: row.createdOnPlatform,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
              },
            ] as const,
          ]
    )
  );
}

/**
 * Legacy rows for the sessions Session Sync already listed. They enrich the summary with fields
 * Session Sync does not own (`profileId` and git fallbacks), so this read is keyed only by the
 * listed session ids and never shares the legacy-only page's filter or limit.
 */
async function readLegacyRootEnrichment(
  env: Pick<Env, 'HYPERDRIVE'>,
  params: RootSessionsParams,
  sessionIds: string[]
): Promise<Map<string, LegacyRootSession>> {
  const ids = sessionIds.filter(id => id.length > 0 && !id.includes('\u0000'));
  if (ids.length === 0) return new Map();
  const rows = await getPgDb(env)
    .select(legacyRootColumns)
    .from(cli_sessions_v2)
    .leftJoin(cloud_agent_worktrees, legacyRootWorkspaceJoin())
    .where(and(legacyRootConditions(params), inArray(cli_sessions_v2.session_id, ids)));
  return legacyRootMap(rows);
}

/**
 * A bounded page of live legacy root rows for chats Session Sync has not adopted yet. Session Sync
 * is the authority for an adopted chat, but a chat created before the manifest migration may have
 * no summary; merging its row keeps it discoverable.
 */
async function readLegacyRootSessions(
  env: Pick<Env, 'HYPERDRIVE'>,
  params: RootSessionsParams,
  listedSessionIds: string[]
): Promise<Map<string, LegacyRootSession>> {
  const cursor =
    params.cursor === undefined ? undefined : decodeCloudAgentRootSessionsCursor(params.cursor);
  const listed = listedSessionIds.filter(id => id.length > 0 && !id.includes('\u0000'));
  // `cli_sessions_v2.updated_at` has microsecond precision while the root-session contract and
  // cursors use milliseconds. Compare and order on the same millisecond instant as the final sort
  // so rows in the cursor's millisecond are neither skipped nor duplicated. `date_bin` is immutable
  // on `timestamptz` (unlike `date_trunc`), so this expression matches the concurrent partial
  // expression index `IDX_cli_sessions_v2_user_updated_ms_session`.
  const updatedAtMs = sql`date_bin('1 millisecond', ${cli_sessions_v2.updated_at}, '1970-01-01 00:00:00+00'::timestamptz)`;
  const rows = await getPgDb(env)
    .select(legacyRootColumns)
    .from(cli_sessions_v2)
    .leftJoin(cloud_agent_worktrees, legacyRootWorkspaceJoin())
    .where(
      and(
        legacyRootConditions(params),
        listed.length === 0 ? undefined : notInArray(cli_sessions_v2.session_id, listed),
        params.workspaceId === undefined
          ? undefined
          : eq(cli_sessions_v2.cloud_agent_worktree_id, params.workspaceId),
        params.start === undefined
          ? undefined
          : sql`${cli_sessions_v2.updated_at} >= ${new Date(params.start)}`,
        cursor === undefined
          ? undefined
          : or(
              lt(updatedAtMs, new Date(cursor.updatedAt)),
              and(
                eq(updatedAtMs, new Date(cursor.updatedAt)),
                lt(cli_sessions_v2.session_id, cursor.sessionId)
              )
            )
      )
    )
    .orderBy(desc(updatedAtMs), desc(cli_sessions_v2.session_id))
    .limit(Math.min((params.limit ?? 100) + 1, ROOT_SESSION_ROW_CAP));
  return legacyRootMap(rows);
}

/**
 * One page of the caller's Cloud Agent root sessions, ordered by `(updatedAt, sessionId)` desc.
 * `null` means Session Sync could not answer; each caller decides whether to fail or keep its
 * current state.
 */
export async function listHostedRootSessions(
  env: RootSessionEnv,
  ctx: SecretsExecutionContext | undefined,
  params: RootSessionsParams
): Promise<CloudAgentRootSessionsPage | null> {
  const summaries = await readSummaries(env, ctx, params);
  if (summaries === null) return null;
  const cloudAgentSessionIds = [
    ...new Set(summaries.flatMap(summary => summary.cloudAgentSessionId ?? [])),
  ];
  const listedSummarySessionIds = summaries.flatMap(summary =>
    summary.cloudAgentSessionId === null ? [] : [summary.sessionID]
  );
  let placements: Map<string, WorkspacePlacement>;
  let legacyEnrichment: Map<string, LegacyRootSession>;
  let legacyRoots: Map<string, LegacyRootSession>;
  try {
    [placements, legacyEnrichment, legacyRoots] = await Promise.all([
      readWorkspacePlacements(env, params, cloudAgentSessionIds),
      readLegacyRootEnrichment(env, params, listedSummarySessionIds),
      readLegacyRootSessions(env, params, listedSummarySessionIds),
    ]);
  } catch {
    // A database failure here must not reach the global tail's raw-error logger: the query
    // parameters can carry owner and session ids.
    logUnavailable('discovery_failed');
    return null;
  }
  const start = params.start === undefined ? undefined : new Date(params.start).getTime();
  const cursor =
    params.cursor === undefined ? undefined : decodeCloudAgentRootSessionsCursor(params.cursor);

  const items: CloudAgentRootSessionSummary[] = [];
  const listed = new Set<string>();
  for (const summary of summaries) {
    if (summary.cloudAgentSessionId === null) continue;
    const placement = placements.get(summary.cloudAgentSessionId);
    const legacy = legacyEnrichment.get(summary.sessionID);
    const workspaceId = placement
      ? cloudAgentWorktreeIdSchema.safeParse(placement.worktreeId)
      : null;
    listed.add(summary.sessionID);
    items.push({
      kiloSessionId: summary.sessionID,
      cloudAgentSessionId: summary.cloudAgentSessionId,
      workspaceId: workspaceId?.success ? workspaceId.data : null,
      userId: params.userId,
      organizationId: summary.tenant.type === 'organization' ? summary.tenant.id : null,
      title: summary.title?.slice(0, MAX_TITLE_CHARACTERS) ?? null,
      gitUrl: safeGitUrl(placement?.gitUrl ?? legacy?.gitUrl ?? null),
      gitBranch: safeGitBranch(placement?.gitBranch ?? legacy?.gitBranch ?? null),
      profileId: legacy?.profileId ?? null,
      createdOnPlatform: summary.createdOnPlatform ?? 'unknown',
      created: summary.createdAt,
      updated: summary.updatedAt,
    });
  }
  // A chat Session Sync has not adopted yet keeps its legacy row's identity, so a pre-migration
  // root stays discoverable. The summary wins for a chat both sources know.
  for (const legacy of legacyRoots.values()) {
    if (listed.has(legacy.sessionId)) continue;
    const workspaceId =
      legacy.worktreeId === null ? null : cloudAgentWorktreeIdSchema.safeParse(legacy.worktreeId);
    items.push({
      kiloSessionId: legacy.sessionId,
      cloudAgentSessionId: legacy.cloudAgentSessionId,
      workspaceId: workspaceId?.success ? workspaceId.data : null,
      userId: params.userId,
      organizationId: legacy.organizationId,
      title: legacy.title?.slice(0, MAX_TITLE_CHARACTERS) ?? null,
      gitUrl: safeGitUrl(legacy.gitUrl),
      gitBranch: safeGitBranch(legacy.gitBranch),
      profileId: legacy.profileId,
      createdOnPlatform: legacy.createdOnPlatform,
      created: Date.parse(legacy.createdAt),
      updated: Date.parse(legacy.updatedAt),
    });
  }
  const filtered = items
    .filter(item => {
      if (params.workspaceId !== undefined && item.workspaceId !== params.workspaceId) {
        return false;
      }
      if (start !== undefined && item.updated < start) return false;
      if (cursor !== undefined) {
        const cursorTime = new Date(cursor.updatedAt).getTime();
        if (item.updated > cursorTime) return false;
        if (item.updated === cursorTime && item.kiloSessionId >= cursor.sessionId) {
          return false;
        }
      }
      return true;
    })
    .sort(
      (left, right) =>
        right.updated - left.updated || right.kiloSessionId.localeCompare(left.kiloSessionId)
    );

  const limit = params.limit ?? 100;
  const page = filtered.slice(0, limit);
  const hasMore = filtered.length > limit;
  const last = page.at(-1);
  return {
    items: page,
    nextCursor:
      hasMore && last !== undefined
        ? encodeCloudAgentRootSessionsCursor({
            updatedAt: new Date(last.updated).toISOString(),
            sessionId: last.kiloSessionId,
          })
        : null,
  };
}
