import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { WorkerDb } from '@kilocode/db/client';
import {
  WORKSPACE_IDENTITY_CONFLICT,
  type AssertHostedWorkspaceSessionDeletableParams,
  type CloudAgentWorktreeId,
  type DeleteHostedWorkspaceSessionParams,
  type DeleteHostedWorkspaceSessionResult,
  type ManagedPersonalSessionDeleteParams,
} from '@kilocode/session-ingest-contracts';
import {
  assertHostedWorkspaceSessionDeletableRows,
  commitPersonalSessionEraseRows,
  confirmManagedPersonalSessionTeardownRows,
  deleteHostedWorkspaceSessionRows,
  prepareManagedPersonalSessionDeleteRows,
  settleManagedPersonalSessionEraseRows,
} from '@kilocode/worker-utils/cloud-agent-hosted-session-db';
import {
  loadHostedDeleteRecord,
  settleHostedDeleteRecord,
} from '@kilocode/worker-utils/cloud-agent-hosted-common';
import { deleteHostedSession } from '../session-sync-hosted-lifecycle.js';
import { getPgDb } from '../db/pg.js';
import { retireHostedSessionContent } from './hosted-session-ownership.js';
import type { Env } from '../types.js';

/**
 * Cloud Agent Next's delete paths for hosted chats and standalone sessions. Session Sync
 * tombstones run from the committed PostgreSQL record, so a retry with no rows still finishes.
 */

export async function assertHostedWorkspaceSessionDeletable(
  env: Env,
  params: AssertHostedWorkspaceSessionDeletableParams
): Promise<{ workspaceId: CloudAgentWorktreeId | null }> {
  return assertHostedWorkspaceSessionDeletableRows(getPgDb(env), params);
}

/**
 * Tombstones every binding of a committed hosted delete and settles the record only when every
 * tombstone succeeded. A pending result stays replayable by a caller retry or the sweep.
 */
async function tombstoneHostedDelete(
  env: Env,
  ctx: SecretsExecutionContext | undefined,
  identity: { kiloUserId: string; sessionId: string }
): Promise<boolean> {
  const db = getPgDb(env);
  const record = await loadHostedDeleteRecord(db, identity);
  if (record === undefined || record.status === 'completed') return false;
  for (const binding of record.bindings) {
    const outcome = await deleteHostedSession(env, ctx, {
      userId: identity.kiloUserId,
      kiloSessionId: binding.kiloSessionId,
      cloudAgentSessionId: binding.cloudAgentSessionId,
      organizationId: binding.organizationId,
    });
    if (outcome === 'failed') return true;
  }
  await settleHostedDeleteRecord(db, identity);
  return false;
}

/**
 * Deletes one hosted chat from its workspace. The row removal and the durable delete record commit
 * together; the Session Sync tombstone and the legacy content cleanup follow.
 */
export async function deleteHostedWorkspaceSession(
  env: Env,
  ctx: SecretsExecutionContext | undefined,
  params: DeleteHostedWorkspaceSessionParams
): Promise<DeleteHostedWorkspaceSessionResult> {
  const db = getPgDb(env);
  const outcome = await deleteHostedWorkspaceSessionRows(db, params);
  await retireDeletedContent(db, params.kiloUserId, params.sessionId, outcome.deletedSessionIds);
  const hostedCleanupPending = await tombstoneHostedDelete(env, ctx, {
    kiloUserId: params.kiloUserId,
    sessionId: params.sessionId,
  }).catch(() => true);
  return {
    success: true,
    sessionId: params.sessionId,
    deletedSessionIds: outcome.deletedSessionIds,
    hostedCleanupPending,
  };
}

async function retireDeletedContent(
  db: WorkerDb,
  kiloUserId: string,
  rootSessionId: string,
  sessionIds: readonly string[]
): Promise<void> {
  if (sessionIds.length === 0) return;
  await retireHostedSessionContent(db, { kiloUserId, rootSessionId, sessionIds }).catch(
    () => undefined
  );
}

export async function prepareManagedPersonalSessionDelete(
  env: Env,
  params: ManagedPersonalSessionDeleteParams
): Promise<Pick<ManagedPersonalSessionDeleteParams, 'generation'>> {
  return prepareManagedPersonalSessionDeleteRows(getPgDb(env), params);
}

export async function confirmManagedPersonalSessionTeardown(
  env: Env,
  params: ManagedPersonalSessionDeleteParams
): Promise<void> {
  return confirmManagedPersonalSessionTeardownRows(getPgDb(env), params);
}

/**
 * Erases a standalone hosted session after its runtime acknowledged the delete: remove any legacy
 * rows, tombstone Session Sync, settle the managed-delete ledger and arm the content worklist.
 */
export async function eraseManagedPersonalSession(
  env: Env,
  ctx: SecretsExecutionContext | undefined,
  params: AssertHostedWorkspaceSessionDeletableParams
): Promise<void> {
  const db = getPgDb(env);
  const erased = await commitPersonalSessionEraseRows(
    db,
    params.kiloUserId,
    params.sessionId,
    params.cloudAgentSessionId
  );
  if (erased.kind === 'workspace_conflict') throw new Error(WORKSPACE_IDENTITY_CONFLICT);
  for (const binding of erased.kind === 'deleted' ? erased.bindings : []) {
    const outcome = await deleteHostedSession(env, ctx, {
      userId: params.kiloUserId,
      kiloSessionId: binding.kiloSessionId,
      cloudAgentSessionId: binding.cloudAgentSessionId,
      organizationId: binding.organizationId,
    });
    if (outcome === 'failed') throw new Error('session_sync_tombstone_failed');
  }
  await settleManagedPersonalSessionEraseRows(db, params);
}
