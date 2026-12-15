import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type {
  BeginCloudAgentWorktreeDeletionParams,
  CanDestroyCloudAgentWorktreeSandboxParams,
  CanDestroyCloudAgentWorktreeSandboxResult,
  CloudAgentWorktreeDeletionParams,
  CloudAgentWorktreeDeletionResult,
  CloudAgentWorktreeDeletionState,
  RecordCloudAgentWorktreeCleanupParams,
} from '@kilocode/session-ingest-contracts';
import {
  beginWorktreeDeletionOn,
  canDestroyWorktreeSandboxRows,
  deleteWorktreeContentRows,
  finalizeWorktreeDeletionOn,
  inspectWorktreeDeletionRows,
  journaledSessionIdentities,
  readWorktreeDeletionManifest,
  recordWorktreeCleanupOn,
} from '@kilocode/worker-utils/cloud-agent-worktree-db';
import { deleteHostedSession } from '../session-sync-hosted-lifecycle.js';
import { getPgDb } from '../db/pg.js';
import type { Env } from '../types.js';
import { retireHostedSessionContent } from './hosted-session-ownership.js';

/**
 * The durable workspace-deletion journal over Cloud Agent Next's own PostgreSQL connection. The
 * journal keeps its manifest until the final tombstone, so every step is safe to retry.
 */

export async function beginWorktreeDeletion(
  env: Env,
  params: BeginCloudAgentWorktreeDeletionParams
): Promise<CloudAgentWorktreeDeletionState> {
  return getPgDb(env).transaction(tx => beginWorktreeDeletionOn(tx, params));
}

export async function inspectWorktreeDeletion(
  env: Env,
  params: BeginCloudAgentWorktreeDeletionParams
): Promise<CloudAgentWorktreeDeletionState> {
  return inspectWorktreeDeletionRows(getPgDb(env), params);
}

export async function recordWorktreeCleanup(
  env: Env,
  params: RecordCloudAgentWorktreeCleanupParams
): Promise<CloudAgentWorktreeDeletionState> {
  return getPgDb(env).transaction(tx => recordWorktreeCleanupOn(tx, params));
}

export async function canDestroyWorktreeSandbox(
  env: Env,
  params: CanDestroyCloudAgentWorktreeSandboxParams
): Promise<CanDestroyCloudAgentWorktreeSandboxResult> {
  return canDestroyWorktreeSandboxRows(getPgDb(env), params);
}

/**
 * Tombstones every journaled session in Session Sync. A refusal aborts the attempt so the journal
 * keeps the work eligible for a retry; a deployment that cannot reach Session Sync keeps its
 * PostgreSQL-only behavior.
 */
async function tombstoneJournal(
  env: Env,
  ctx: SecretsExecutionContext | undefined,
  params: CloudAgentWorktreeDeletionParams,
  state: CloudAgentWorktreeDeletionState
): Promise<void> {
  for (const session of journaledSessionIdentities(state)) {
    const outcome = await deleteHostedSession(env, ctx, {
      kiloSessionId: session.kiloSessionId,
      cloudAgentSessionId: session.cloudAgentSessionId,
      userId: params.kiloUserId,
      organizationId: params.organizationId ?? null,
    });
    if (outcome === 'failed') throw new Error('session_sync_tombstone_failed');
  }
}

/**
 * Logical delete: remove every journaled legacy session row and revoke its public share, then
 * tombstone Session Sync. The journal and runtime locations stay for a later runtime cleanup.
 */
export async function deleteWorktreeContent(
  env: Env,
  ctx: SecretsExecutionContext | undefined,
  params: CloudAgentWorktreeDeletionParams
): Promise<CloudAgentWorktreeDeletionResult> {
  const db = getPgDb(env);
  const state = await readWorktreeDeletionManifest(db, params);
  const sessionIds = state.manifest.sessions.map(session => session.sessionId);
  if (state.completed) return { success: true, deletedSessionIds: sessionIds };
  const deletion = await db.transaction(tx => deleteWorktreeContentRows(tx, params, sessionIds));
  await retireHostedSessionContent(db, {
    kiloUserId: params.kiloUserId,
    rootSessionId: params.worktreeId,
    sessionIds: deletion.deletedSessionIds,
  });
  await tombstoneJournal(env, ctx, params, state);
  return { success: true, deletedSessionIds: deletion.deletedSessionIds };
}

/**
 * Content deletion plus the terminal tombstone that clears the manifest, runtime locations and the
 * legacy tab arrays while retaining the workspace row's identity.
 */
export async function completeWorktreeDeletion(
  env: Env,
  ctx: SecretsExecutionContext | undefined,
  params: CloudAgentWorktreeDeletionParams
): Promise<CloudAgentWorktreeDeletionResult> {
  const db = getPgDb(env);
  const state = await readWorktreeDeletionManifest(db, params);
  const sessionIds = state.manifest.sessions.map(session => session.sessionId);
  if (!state.completed) {
    const deletion = await db.transaction(tx => deleteWorktreeContentRows(tx, params, sessionIds));
    await retireHostedSessionContent(db, {
      kiloUserId: params.kiloUserId,
      rootSessionId: params.worktreeId,
      sessionIds: deletion.deletedSessionIds,
    });
    await tombstoneJournal(env, ctx, params, state);
  }
  const deletedSessionIds = await db.transaction(tx =>
    finalizeWorktreeDeletionOn(tx, params, sessionIds)
  );
  return { success: true, deletedSessionIds };
}
