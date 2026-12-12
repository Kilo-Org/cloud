import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import type { CreateSessionForCloudAgentParams } from '@kilocode/session-ingest-contracts';
import {
  appendCloudAgentWorktreeSession,
  firstWorktreeSessionId,
  registerCloudAgentWorktreeInTransaction,
  WORKTREE_DELETING,
} from '@kilocode/worker-utils/cloud-agent-worktree-db';
import {
  canCreateCliSessionForUser,
  insertSessionRetirements,
  isSessionRetired,
  lockSessionRetirement,
  lockWorktreeManifests,
  readWorktreeSessionManifest,
  removeDeletedSessionsFromManifests,
  removeWorkspaceSessionTabs,
  USER_SESSION_ADMISSION_ERROR,
} from '@kilocode/worker-utils/cloud-agent-hosted-common';
import { and, eq } from 'drizzle-orm';

/**
 * Cloud Agent Next's ownership write for one hosted chat. The workspace and its membership
 * manifest are the authority; no `cli_sessions_v2` row is created for a Cloud Agent session.
 */

export type HostedSessionOwnershipResult =
  | { status: 'ready' | 'replayed'; cloudAgentSessionId: string }
  | { status: 'rejected'; code: 'session_retired' | 'destination_conflict' | 'worktree_deleting' };

export type HostedSessionOwnershipOptions = {
  /**
   * Sandbox v1 first-chat selection. The anchor Session DO probe runs before this call; the
   * boolean is only a hint. Present means the caller owns the workspace-anchor and reclaim
   * semantics; undefined keeps the other callers' conflict behavior exactly.
   */
  preferWorkspaceAnchor?: boolean;
};

export async function createHostedSessionOwnership(
  db: Pick<WorkerDb, 'transaction'>,
  params: CreateSessionForCloudAgentParams,
  options?: HostedSessionOwnershipOptions
): Promise<HostedSessionOwnershipResult> {
  try {
    return await db.transaction(async tx => {
      await lockSessionRetirement(tx, params.kiloUserId, [params.sessionId]);
      if (await isSessionRetired(tx, params.kiloUserId, params.sessionId)) {
        return { status: 'rejected', code: 'session_retired' } as const;
      }
      if (!(await canCreateCliSessionForUser(tx, params.kiloUserId))) {
        throw new Error(USER_SESSION_ADMISSION_ERROR);
      }
      await registerCloudAgentWorktreeInTransaction(tx, params);
      if (params.cloudAgentWorktreeId === undefined) {
        return { status: 'ready', cloudAgentSessionId: params.cloudAgentSessionId } as const;
      }
      const worktreeId = params.cloudAgentWorktreeId;
      const [worktree] = await tx
        .select({
          sessionManifest: cloud_agent_worktrees.session_manifest,
          version: cloud_agent_worktrees.version,
        })
        .from(cloud_agent_worktrees)
        .where(eq(cloud_agent_worktrees.worktree_id, worktreeId))
        .limit(1)
        .for('update');
      const entries = readWorktreeSessionManifest(worktree?.sessionManifest).entries;
      const existing = entries.find(entry => entry.sessionId === params.sessionId);
      // The anchor hint marks the Sandbox v1 caller. Such a caller reclaims the exact stored
      // binding; every other caller keeps the conflict answer for a different proposed id.
      const anchorSelection =
        options?.preferWorkspaceAnchor !== undefined && worktree?.version === 2;
      if (existing !== undefined) {
        if (!anchorSelection && existing.cloudAgentSessionId !== params.cloudAgentSessionId) {
          return { status: 'rejected', code: 'destination_conflict' } as const;
        }
        return {
          status: 'replayed',
          cloudAgentSessionId: existing.cloudAgentSessionId,
        } as const;
      }
      let cloudAgentSessionId = params.cloudAgentSessionId;
      if (anchorSelection) {
        // A pre-cutover first chat may exist only in the retired row. Read its exact binding
        // under the same lock before choosing a new id; the read never writes that row.
        const [owned] = await tx
          .select({ cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id })
          .from(cli_sessions_v2)
          .where(
            and(
              eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
              eq(cli_sessions_v2.session_id, params.sessionId),
              eq(cli_sessions_v2.cloud_agent_worktree_id, worktreeId)
            )
          )
          .limit(1);
        if (owned?.cloudAgentSessionId != null) {
          cloudAgentSessionId = owned.cloudAgentSessionId;
        } else if (options.preferWorkspaceAnchor && entries.length === 0) {
          cloudAgentSessionId = firstWorktreeSessionId(worktreeId);
        }
      }
      await appendCloudAgentWorktreeSession(tx, { ...params, cloudAgentSessionId });
      return { status: 'ready', cloudAgentSessionId } as const;
    });
  } catch (error) {
    if (error instanceof Error && error.message === WORKTREE_DELETING) {
      return { status: 'rejected', code: 'worktree_deleting' };
    }
    throw error;
  }
}

/**
 * Removes the ownership a failed create left behind: the legacy row when one exists, its tab
 * entries and its manifest membership. It never retires the session ID, so the same create may run
 * again.
 */
export async function rollbackHostedSessionOwnership(
  db: Pick<WorkerDb, 'transaction'>,
  params: { kiloUserId: string; sessionId: string; worktreeId: string | null }
): Promise<void> {
  await db.transaction(async tx => {
    await lockWorktreeManifests(tx, params.worktreeId === null ? [] : [params.worktreeId]);
    const owned = and(
      eq(cli_sessions_v2.session_id, params.sessionId),
      eq(cli_sessions_v2.kilo_user_id, params.kiloUserId)
    );
    const [row] = await tx
      .select({ worktreeId: cli_sessions_v2.cloud_agent_worktree_id })
      .from(cli_sessions_v2)
      .where(owned)
      .limit(1)
      .for('update');
    if (row) {
      await removeWorkspaceSessionTabs(tx, params.kiloUserId, {
        session_id: params.sessionId,
        cloud_agent_worktree_id: row.worktreeId,
      });
      await tx.delete(cli_sessions_v2).where(owned);
    }
    await removeDeletedSessionsFromManifests(tx, [
      { session_id: params.sessionId, cloud_agent_worktree_id: params.worktreeId },
    ]);
  });
}

/**
 * Arms the asynchronous content-cleanup worklist for a deleted hosted session. Session Ingest's
 * scheduled sweep clears the legacy Durable Object content this session may still hold.
 */
export async function retireHostedSessionContent(
  db: Pick<WorkerDb, 'transaction'>,
  params: { kiloUserId: string; rootSessionId: string; sessionIds: readonly string[] }
): Promise<void> {
  if (params.sessionIds.length === 0) return;
  await db.transaction(tx => insertSessionRetirements(tx, params));
}
