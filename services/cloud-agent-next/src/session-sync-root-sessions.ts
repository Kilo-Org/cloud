import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { STS_SESSION_SYNC_SUMMARIES_READ } from '@kilocode/sts-contracts';
import { createSessionSyncInternalClient } from '@kilocode/worker-utils/session-sync-internal-client';
import { queryAccessibleKiloSession } from '@kilocode/worker-utils/cloud-agent-session-access';
import {
  SESSION_SYNC_LIST_MAX_LIMIT,
  type SessionSummary,
  type SessionSyncTenant,
} from '@kilocode/worker-utils/session-sync-internal-contract';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import {
  cloudAgentWorktreeIdSchema,
  decodeCloudAgentRootSessionsCursor,
  encodeCloudAgentRootSessionsCursor,
  worktreeSessionManifestEntrySchema,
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
import { and, desc, eq, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { isValidGitUrl, sanitizeGitUrl } from '@kilocode/worker-utils/git-url';
import { getPgDb } from './db/pg.js';
import { logger } from './logger.js';
import { lookupHostedSession } from './session-sync-hosted-lifecycle.js';
import { resolveHostedRootSession } from './persistence/hosted-workspace-read.js';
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
export const HOSTED_ROOT_SESSION_ROW_CAP = 2_000;
const MAX_TITLE_CHARACTERS = 512;
const manifestSchema = z.array(worktreeSessionManifestEntrySchema);

type RootSessionEnv = Pick<Env, 'SESSION_SYNC' | 'STS' | 'HYPERDRIVE'>;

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

function readManifest(value: unknown) {
  const parsed = manifestSchema.safeParse(value);
  return parsed.success ? parsed.data : [];
}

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

/** The summary client for one call, or `null` when the bindings or the token are unavailable. */
async function summaryClient(env: RootSessionEnv, ctx: SecretsExecutionContext | undefined) {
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
    ctx
  );
  if (read.kind !== 'token') {
    logUnavailable(read.reason);
    return null;
  }
  return createSessionSyncInternalClient({
    origin: SESSION_SYNC_ORIGIN,
    token: read.token,
    fetch: (input, init) => binding.fetch(input, init),
  });
}

async function readSummaries(
  env: RootSessionEnv,
  ctx: SecretsExecutionContext | undefined,
  params: RootSessionsParams
) {
  const client = await summaryClient(env, ctx);
  if (client === null) return null;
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
      if (page.value.nextCursor === null) break;
      if (summaries.length >= HOSTED_ROOT_SESSION_ROW_CAP) {
        logger
          .withFields({ logTag: 'session_sync_root_sessions', reason: 'row_cap' })
          .warn('Cloud Agent root sessions are truncated');
        return summaries;
      }
      cursor = page.value.nextCursor;
    }
  }
  return summaries;
}

async function readWorkspacePlacements(
  env: Pick<Env, 'HYPERDRIVE'>,
  params: RootSessionsParams
): Promise<Map<string, WorkspacePlacement>> {
  const rows = await getPgDb(env)
    .select({
      worktreeId: cloud_agent_worktrees.worktree_id,
      gitUrl: cloud_agent_worktrees.git_url,
      gitBranch: cloud_agent_worktrees.git_branch,
      sessionManifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.kilo_user_id, params.userId),
        params.organizationId === undefined
          ? activeOrganizationAccessSql(cloud_agent_worktrees.organization_id, params.userId)
          : params.organizationId === null
            ? isNull(cloud_agent_worktrees.organization_id)
            : eq(cloud_agent_worktrees.organization_id, params.organizationId),
        isNull(cloud_agent_worktrees.deletion_started_at),
        isNull(cloud_agent_worktrees.deletion_completed_at)
      )
    );
  const placements = new Map<string, WorkspacePlacement>();
  for (const row of rows) {
    for (const entry of readManifest(row.sessionManifest)) {
      placements.set(entry.cloudAgentSessionId, {
        worktreeId: row.worktreeId,
        gitUrl: row.gitUrl,
        gitBranch: row.gitBranch,
      });
    }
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
  params: RootSessionsParams
): Promise<Map<string, LegacyRootSession>> {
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
            : eq(cli_sessions_v2.organization_id, params.organizationId),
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
    .orderBy(desc(cli_sessions_v2.updated_at))
    .limit(HOSTED_ROOT_SESSION_ROW_CAP);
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
 * One bounded page of the caller's session summaries in one tenant, including the stored status.
 * A caller that already knows the workspace tenant reads exactly that tenant.
 */
export async function readHostedSummaryRows(
  env: RootSessionEnv,
  ctx: SecretsExecutionContext | undefined,
  params: { userId: string; organizationId: string | null | undefined; limit?: number }
): Promise<SessionSummary[] | null> {
  const client = await summaryClient(env, ctx);
  if (client === null) return null;
  const tenant: SessionSyncTenant =
    params.organizationId === undefined
      ? tenantOf(null, params.userId)
      : tenantOf(params.organizationId, params.userId);
  const page = await client.listSessionSummaries(params.userId, {
    version: 1,
    tenant,
    cloudAgentOnly: true,
    limit: Math.min(params.limit ?? SESSION_SYNC_LIST_MAX_LIMIT, SESSION_SYNC_LIST_MAX_LIMIT),
  });
  if (!page.ok) {
    logUnavailable(page.code);
    return null;
  }
  return page.value.summaries;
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
  let placements: Map<string, WorkspacePlacement>;
  let legacyRoots: Map<string, LegacyRootSession>;
  try {
    [placements, legacyRoots] = await Promise.all([
      readWorkspacePlacements(env, params),
      readLegacyRootSessions(env, params),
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

/**
 * Resolves the Cloud Agent session behind a Kilo session, honouring a hosted token's tenant. The
 * Session Sync summary index is the authority; a historical chat keeps its retired ownership row.
 * `unavailable` is a transient dependency failure and is never reported as a missing session.
 */
export type HostedRootSessionResolution =
  | { kind: 'found'; cloudAgentSessionId: string }
  | { kind: 'missing' }
  | { kind: 'unavailable'; code: string };

export async function resolveHostedRootSessionForKiloSession(
  env: Pick<Env, 'HYPERDRIVE' | 'SESSION_SYNC' | 'STS'>,
  ctx: SecretsExecutionContext | undefined,
  params: { userId: string; kiloSessionId: string; organizationId?: string | null }
): Promise<HostedRootSessionResolution> {
  const lookup = await lookupHostedSession(env, ctx, {
    userId: params.userId,
    sessionId: params.kiloSessionId,
  });
  if (!lookup.ok) {
    if (!lookup.transient) return { kind: 'unavailable', code: lookup.code };
    return { kind: 'unavailable', code: lookup.code };
  }
  if (lookup.summary !== null) {
    const tenantMatches =
      params.organizationId === undefined ||
      (params.organizationId === null
        ? lookup.summary.tenant.type === 'user' && lookup.summary.tenant.id === params.userId
        : lookup.summary.tenant.type === 'organization' &&
          lookup.summary.tenant.id === params.organizationId);
    if (!tenantMatches) return { kind: 'missing' };
    if (lookup.summary.cloudAgentSessionId === null) return { kind: 'missing' };
    return { kind: 'found', cloudAgentSessionId: lookup.summary.cloudAgentSessionId };
  }
  try {
    const db = getPgDb(env);
    // The summary index proves live membership for its tenant. Without a summary the stored
    // ownership row or manifest must still prove the caller's current access before it resolves.
    const accessible = await queryAccessibleKiloSession(db, {
      kiloUserId: params.userId,
      kiloSessionId: params.kiloSessionId,
      ...(params.organizationId === undefined
        ? {}
        : { expectedOrganizationId: params.organizationId }),
    });
    if (accessible === null) return { kind: 'missing' };
    const legacy = await resolveHostedRootSession(db, {
      kiloUserId: params.userId,
      kiloSessionId: params.kiloSessionId,
      organizationId: params.organizationId,
    });
    return legacy === null ? { kind: 'missing' } : { kind: 'found', ...legacy };
  } catch {
    return { kind: 'unavailable', code: 'lookup_failed' };
  }
}
