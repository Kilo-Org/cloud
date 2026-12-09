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
  worktreeSessionManifestEntrySchema,
  type CloudAgentRootSessionsPage,
  type CloudAgentRootSessionSummary,
} from '@kilocode/session-ingest-contracts';
import { cloud_agent_worktrees } from '@kilocode/db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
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
const manifestSchema = z.array(worktreeSessionManifestEntrySchema);

type RootSessionEnv = Pick<Env, 'SESSION_SYNC' | 'STS' | 'HYPERDRIVE'>;

type RootSessionsParams = {
  userId: string;
  /** The tenant scope; `null` is the user's personal tenant. */
  organizationId: string | null;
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
    ctx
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
  const tenant = tenantOf(params.organizationId, params.userId);
  const summaries = [];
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
      logUnavailable(page.code);
      return null;
    }
    summaries.push(...page.value.summaries);
    if (page.value.nextCursor === null) break;
    if (summaries.length >= ROOT_SESSION_ROW_CAP) {
      logger
        .withFields({ logTag: 'session_sync_root_sessions', reason: 'row_cap' })
        .warn('Cloud Agent root sessions are truncated');
      break;
    }
    cursor = page.value.nextCursor;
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
        params.organizationId === null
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
  const placements = await readWorkspacePlacements(env, params);
  const start = params.start === undefined ? undefined : new Date(params.start).getTime();
  const cursor =
    params.cursor === undefined ? undefined : decodeCloudAgentRootSessionsCursor(params.cursor);

  const items: CloudAgentRootSessionSummary[] = summaries
    .flatMap(summary => {
      if (summary.cloudAgentSessionId === null) return [];
      const placement = placements.get(summary.cloudAgentSessionId);
      const workspaceId = placement
        ? cloudAgentWorktreeIdSchema.safeParse(placement.worktreeId)
        : null;
      return [
        {
          kiloSessionId: summary.sessionID,
          cloudAgentSessionId: summary.cloudAgentSessionId,
          workspaceId: workspaceId?.success ? workspaceId.data : null,
          userId: params.userId,
          organizationId: params.organizationId,
          title: summary.title?.slice(0, MAX_TITLE_CHARACTERS) ?? null,
          gitUrl: placement?.gitUrl ?? null,
          gitBranch: placement?.gitBranch ?? null,
          profileId: null,
          createdOnPlatform: summary.createdOnPlatform ?? 'unknown',
          created: summary.createdAt,
          updated: summary.updatedAt,
        },
      ];
    })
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
  const page = items.slice(0, limit);
  const hasMore = items.length > limit;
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
