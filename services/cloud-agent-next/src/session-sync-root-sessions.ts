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
  cliSessionUpdatedAtMillisecond,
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
import { and, desc, eq, gte, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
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

type RootSessionsCursor = ReturnType<typeof decodeCloudAgentRootSessionsCursor>;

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

function summaryEligible(
  summary: { sessionID: string; updatedAt: number },
  cursor: Readonly<{ sessionId: string; updatedAtMs: number }> | undefined,
  start: number | undefined
): boolean {
  if (start !== undefined && summary.updatedAt < start) return false;
  if (cursor !== undefined) {
    if (summary.updatedAt > cursor.updatedAtMs) return false;
    if (summary.updatedAt === cursor.updatedAtMs && summary.sessionID >= cursor.sessionId) {
      return false;
    }
  }
  return true;
}

function summaryOrder(
  left: { sessionID: string; updatedAt: number },
  right: { sessionID: string; updatedAt: number }
): number {
  return right.updatedAt - left.updatedAt || right.sessionID.localeCompare(left.sessionID);
}

async function readSummaries(
  env: RootSessionEnv,
  ctx: SecretsExecutionContext | undefined,
  params: RootSessionsParams,
  cursor: RootSessionsCursor | undefined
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
  // Session Sync pages are ordered by last activity, not update time, so a recently updated
  // summary can sit anywhere in a tenant's index. Every tenant is scanned up to the shared row
  // cap before the merged rows are ordered by `updatedAt`.
  const pageLimit = SESSION_SYNC_LIST_MAX_LIMIT;
  const start = params.start === undefined ? undefined : new Date(params.start).getTime();
  const cursorBound =
    cursor === undefined
      ? undefined
      : { sessionId: cursor.sessionId, updatedAtMs: new Date(cursor.updatedAt).getTime() };
  const summaries = [];
  let scannedRows = 0;
  for (const tenant of tenants) {
    let pageCursor: string | undefined;
    for (;;) {
      const page = await client.listSessionSummaries(params.userId, {
        version: 1,
        tenant,
        cloudAgentOnly: true,
        limit: pageLimit,
        ...(pageCursor === undefined ? {} : { cursor: pageCursor }),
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
      for (const summary of page.value.summaries) {
        scannedRows++;
        if (summary.cloudAgentSessionId !== null && summaryEligible(summary, cursorBound, start)) {
          summaries.push(summary);
        }
        // The cap covers every tenant and every scanned row together, so tenants full of
        // unlistable rows cannot page indefinitely either.
        if (summaries.length >= ROOT_SESSION_ROW_CAP || scannedRows >= ROOT_SESSION_ROW_CAP) {
          logger
            .withFields({ logTag: 'session_sync_root_sessions', reason: 'row_cap' })
            .warn('Cloud Agent root sessions are truncated');
          return summaries;
        }
      }
      if (page.value.nextCursor === null) break;
      pageCursor = page.value.nextCursor;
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
  const bindableIds = [
    ...new Set(cloudAgentSessionIds.filter(id => id.isWellFormed() && !id.includes('\0'))),
  ];
  if (bindableIds.length === 0) return new Map();
  // PostgreSQL rejects lone UTF-16 surrogates and NUL escapes when casting to jsonb; no stored
  // manifest entry carries either, so such an id matches nothing.
  const probes = bindableIds.map(id => JSON.stringify([{ cloudAgentSessionId: id }]));
  const manifest = cloud_agent_worktrees.session_manifest;
  const requestedSessionId = sql<string>`requested.cloud_agent_session_id`;
  const rows = await getPgDb(env)
    .select({
      cloudAgentSessionId: requestedSessionId,
      worktreeId: cloud_agent_worktrees.worktree_id,
      gitUrl: cloud_agent_worktrees.git_url,
      gitBranch: cloud_agent_worktrees.git_branch,
    })
    .from(cloud_agent_worktrees)
    .innerJoin(
      sql`unnest(${sql.param(bindableIds)}::text[], ${sql.param(probes)}::jsonb[]) AS requested(cloud_agent_session_id, probe)`,
      sql`${manifest} @> requested.probe`
    )
    .where(
      and(
        eq(cloud_agent_worktrees.kilo_user_id, params.userId),
        params.organizationId === undefined
          ? activeOrganizationAccessSql(cloud_agent_worktrees.organization_id, params.userId)
          : params.organizationId === null
            ? isNull(cloud_agent_worktrees.organization_id)
            : and(
                eq(cloud_agent_worktrees.organization_id, params.organizationId),
                activeOrganizationAccessSql(cloud_agent_worktrees.organization_id, params.userId)
              ),
        params.workspaceId === undefined
          ? undefined
          : eq(cloud_agent_worktrees.worktree_id, params.workspaceId),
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

/**
 * The live legacy root rows of the caller's tenant. Session Sync is the authority for an adopted
 * chat, but a chat created before the manifest migration may have no summary yet; merging its row
 * keeps it discoverable. One bounded read replaces the separate per-summary field lookup.
 */
async function readLegacyRootSessions(
  env: Pick<Env, 'HYPERDRIVE'>,
  params: RootSessionsParams,
  cursor: RootSessionsCursor | undefined
): Promise<Map<string, LegacyRootSession>> {
  const limit = params.limit ?? 100;
  // Compare and order at the cursor's millisecond precision: `updated_at` stores microseconds,
  // while the JS merge sorts millisecond-truncated timestamps and breaks ties by session id.
  // The immutable UTC expression matches `IDX_cli_sessions_v2_user_root_updated_ms_session`.
  const updatedAtMillisecond = cliSessionUpdatedAtMillisecond(cli_sessions_v2);
  const cursorUpdatedAt =
    cursor === undefined ? undefined : new Date(cursor.updatedAt).toISOString();
  const rows = await getPgDb(env)
    .select({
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
    })
    .from(cli_sessions_v2)
    .leftJoin(
      cloud_agent_worktrees,
      and(
        eq(cli_sessions_v2.cloud_agent_worktree_id, cloud_agent_worktrees.worktree_id),
        eq(cli_sessions_v2.kilo_user_id, cloud_agent_worktrees.kilo_user_id),
        sql`${cli_sessions_v2.organization_id} IS NOT DISTINCT FROM ${cloud_agent_worktrees.organization_id}`
      )
    )
    .where(
      and(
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
        params.workspaceId === undefined
          ? undefined
          : eq(cli_sessions_v2.cloud_agent_worktree_id, params.workspaceId),
        params.start === undefined
          ? undefined
          : gte(cli_sessions_v2.updated_at, new Date(params.start).toISOString()),
        cursor === undefined || cursorUpdatedAt === undefined
          ? undefined
          : and(
              // The lone range conjunct lets the matching expression index seek to the cursor
              // and walk in `ORDER BY` order; the second keeps the same-millisecond tie check.
              sql`${updatedAtMillisecond} <= (${cursorUpdatedAt}::timestamptz AT TIME ZONE 'UTC')`,
              or(
                sql`${updatedAtMillisecond} < (${cursorUpdatedAt}::timestamptz AT TIME ZONE 'UTC')`,
                lt(cli_sessions_v2.session_id, cursor.sessionId)
              )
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
      )
    )
    .orderBy(desc(updatedAtMillisecond), desc(cli_sessions_v2.session_id))
    .limit(Math.min(limit + 1, ROOT_SESSION_ROW_CAP));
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
 * One page of the caller's Cloud Agent root sessions, ordered by `(updatedAt, sessionId)` desc.
 * `null` means Session Sync could not answer; each caller decides whether to fail or keep its
 * current state.
 */
export async function listHostedRootSessions(
  env: RootSessionEnv,
  ctx: SecretsExecutionContext | undefined,
  params: RootSessionsParams
): Promise<CloudAgentRootSessionsPage | null> {
  const cursor =
    params.cursor === undefined ? undefined : decodeCloudAgentRootSessionsCursor(params.cursor);
  const limit = params.limit ?? 100;
  const summaries = await readSummaries(env, ctx, params, cursor);
  if (summaries === null) return null;
  const usableSummaries = summaries.filter(
    (summary): summary is typeof summary & { cloudAgentSessionId: string } =>
      summary.cloudAgentSessionId !== null
  );
  const listedSummaries =
    params.workspaceId === undefined
      ? [...usableSummaries].sort(summaryOrder).slice(0, Math.min(limit + 1, ROOT_SESSION_ROW_CAP))
      : usableSummaries;
  const cloudAgentSessionIds = [
    ...new Set(listedSummaries.flatMap(summary => summary.cloudAgentSessionId ?? [])),
  ];
  let placements: Map<string, WorkspacePlacement>;
  let legacyRoots: Map<string, LegacyRootSession>;
  try {
    [placements, legacyRoots] = await Promise.all([
      readWorkspacePlacements(env, params, cloudAgentSessionIds),
      readLegacyRootSessions(env, params, cursor),
    ]);
  } catch {
    // A database failure here must not reach the global tail's raw-error logger: the query
    // parameters can carry owner and session ids.
    logUnavailable('discovery_failed');
    return null;
  }
  const start = params.start === undefined ? undefined : new Date(params.start).getTime();

  const items: CloudAgentRootSessionSummary[] = [];
  const listed = new Set<string>();
  for (const summary of listedSummaries) {
    const placement = placements.get(summary.cloudAgentSessionId);
    const legacy = legacyRoots.get(summary.sessionID);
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
