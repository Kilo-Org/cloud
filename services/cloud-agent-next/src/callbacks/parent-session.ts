import { TRPCError } from '@trpc/server';
import { getWorkerDb } from '@kilocode/db/client';
import { isControlPlaneSessionId } from '@kilocode/session-ingest-contracts';
import { parseWorkspaceSessionCallbackTarget } from '@kilocode/worker-utils/cloud-agent-authority';
import { queryAccessibleCloudAgentSessionAndAccount } from '@kilocode/worker-utils/cloud-agent-session-access';
import {
  CHILD_SESSION_CALLBACK_VERSION,
  formatChildQuestionCallbackMetadataPrompt,
  formatChildSessionCallbackMetadataPrompt,
  stripChildCallbackFreeText,
  type ChildSessionCallbackPayload,
} from '@kilocode/worker-utils/cloud-agent-child-callback';
import { fetchSessionMetadata } from '../session/metadata.js';
import { getWorkspaceStub } from '../control-plane/workspace/workspace-stub.js';
import { sameOrganizationId } from '../shared/organization-id.js';
import { isCanonicalMessageId } from '../session/message-id.js';
import { preflightAndQueuePromptMessage } from '../session/queue-message.js';
import type { Env } from '../types.js';
import { classifyCallbackError, type DeliveryResult } from './delivery.js';
import type { CallbackQueueJob, ExecutionCallbackPayload } from './types.js';

const RESULT_MAX_LENGTH = 12_000;

export function callbackResultInfo(payload: ExecutionCallbackPayload): ChildSessionCallbackPayload {
  const result = payload.lastAssistantMessageText || payload.recentActivity;
  return stripChildCallbackFreeText({
    version: CHILD_SESSION_CALLBACK_VERSION,
    cloudAgentSessionId: payload.cloudAgentSessionId,
    kiloSessionId: payload.kiloSessionId,
    messageId: payload.messageId,
    status: payload.status,
    gateResult: payload.gateResult,
    failure: payload.failure,
    failureStage: payload.failureStage,
    resultTruncated:
      (result !== undefined && result.length > RESULT_MAX_LENGTH) ||
      payload.lastAssistantMessageTextTruncation !== undefined ||
      undefined,
  });
}

export function parentSessionCallbackPrompt(
  payload: ExecutionCallbackPayload,
  destinationSessionId?: string
): string {
  return formatChildSessionCallbackMetadataPrompt({
    ...callbackResultInfo(payload),
    ...(destinationSessionId ? { callbackSessionId: destinationSessionId } : {}),
  });
}

export type CallbackWorkspace = {
  workspaceSessionId: string;
  worktreeId: string | null;
  organizationId: string | null;
};

export type CallbackChildLineage = {
  workspaceSessionId: string;
  organizationId: string | null;
};

/**
 * Resolves the child's stored lineage to the workspace that launched it. This
 * reads only the child's metadata; workspace eligibility is checked separately
 * against the authority owner that acts on it.
 */
export async function resolveCallbackChildLineage(
  env: Env,
  userId: string,
  childSessionId: string
): Promise<CallbackChildLineage> {
  const child = await fetchSessionMetadata(env, userId, childSessionId);
  const workspaceSessionId = child?.parentCloudAgentSessionId;
  if (
    !child ||
    child.identity.userId !== userId ||
    child.identity.sessionId !== childSessionId ||
    !workspaceSessionId ||
    !isControlPlaneSessionId(workspaceSessionId) ||
    workspaceSessionId === child.identity.sessionId
  ) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Child session lineage unavailable' });
  }
  return { workspaceSessionId, organizationId: child.identity.orgId ?? null };
}

/**
 * Resolves the child's stored lineage to the workspace that launched it and
 * revalidates that workspace. Callbacks belong to the workspace, so they do not
 * depend on the chat that created it still existing. A deleted or revoked
 * workspace receives no callbacks; an expired one can still notify an existing
 * chat, which runs on that chat's own authorization.
 */
export async function resolveCallbackWorkspace(
  env: Env,
  userId: string,
  childSessionId: string
): Promise<CallbackWorkspace> {
  const lineage = await resolveCallbackChildLineage(env, userId, childSessionId);
  const workspace = await getWorkspaceStub(env, userId, lineage.workspaceSessionId).describe();
  if (
    (workspace.state !== 'active' && workspace.state !== 'expired') ||
    !sameOrganizationId(workspace.organizationId, lineage.organizationId)
  ) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Parent session callback denied' });
  }
  return {
    workspaceSessionId: lineage.workspaceSessionId,
    worktreeId: workspace.worktreeId,
    organizationId: workspace.organizationId,
  };
}

export function hasValidWorkspaceCallbackJob(
  job: CallbackQueueJob
): job is CallbackQueueJob & { parentSession: { userId: string; messageId: string } } {
  const source = job.parentSession;
  return Boolean(
    source?.userId &&
    isCanonicalMessageId(source.messageId) &&
    isControlPlaneSessionId(job.payload.cloudAgentSessionId) &&
    ('type' in job || job.payload.sessionId === job.payload.cloudAgentSessionId)
  );
}

/**
 * Delivers a child result to one existing chat in the child's parent workspace.
 * This path rechecks lineage, workspace, owner, organization and current
 * access before queuing the result.
 */
export async function deliverWorkspaceSessionCallback(
  env: Env,
  job: CallbackQueueJob,
  attempts: number
): Promise<DeliveryResult> {
  const targetSessionId = parseWorkspaceSessionCallbackTarget(job.target.url);
  if (targetSessionId === null || !hasValidWorkspaceCallbackJob(job)) {
    return { type: 'failed', error: 'Invalid workspace session callback' };
  }
  const source = job.parentSession;
  const interaction = 'type' in job;

  try {
    // One client and one 3-branch query resolve both the account state and session access.
    // Start it before the workspace reads so the Postgres round trip overlaps them.
    const sessionAccessOutcome = (async () => {
      try {
        const db = getWorkerDb(env.HYPERDRIVE.connectionString, {
          connectionTimeoutMillis: 2_000,
          query_timeout: 2_000,
        });
        const result = await queryAccessibleCloudAgentSessionAndAccount(db, {
          kiloUserId: source.userId,
          cloudAgentSessionId: targetSessionId,
        });
        return { ok: true as const, ...result };
      } catch (error) {
        return { ok: false as const, error };
      }
    })();
    const [workspace, target] = await Promise.all([
      resolveCallbackWorkspace(env, source.userId, job.payload.cloudAgentSessionId),
      // The named chat only. A deleted target fails rather than moving to another chat.
      fetchSessionMetadata(env, source.userId, targetSessionId),
    ]);
    if (
      !target ||
      target.identity.sessionId !== targetSessionId ||
      target.identity.userId !== source.userId ||
      !sameOrganizationId(target.identity.orgId, workspace.organizationId) ||
      (workspace.worktreeId === null
        ? targetSessionId !== workspace.workspaceSessionId
        : target.workspace?.worktreeId !== workspace.worktreeId)
    ) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Workspace session callback denied' });
    }
    // Only evaluate the database outcome after permanent workspace and target denials have
    // passed, so a denied callback keeps precedence over a transient database failure.
    const sessionAccess = await sessionAccessOutcome;
    if (!sessionAccess.ok) {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Session access is temporarily unavailable',
        cause: sessionAccess.error,
      });
    }
    if (
      !sessionAccess.session ||
      !sameOrganizationId(sessionAccess.session.organizationId, target.identity.orgId ?? null) ||
      sessionAccess.session.kiloSessionId !== target.auth.kiloSessionId
    ) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
    }
    if (!sessionAccess.account || sessionAccess.account.blocked) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Workspace session callback denied' });
    }
    await preflightAndQueuePromptMessage(
      {
        cloudAgentSessionId: targetSessionId,
        turn: {
          type: 'prompt',
          id: source.messageId,
          prompt: interaction
            ? formatChildQuestionCallbackMetadataPrompt(job.payload)
            : parentSessionCallbackPrompt(job.payload, targetSessionId),
        },
      },
      {
        env,
        userId: source.userId,
        prefetchedMetadata: target,
        requireRuntimeAuthorization: true,
      },
      'workspace_session_callback'
    );
    return { type: 'success' };
  } catch (error) {
    return classifyCallbackError(
      error,
      job.payload,
      attempts,
      'Workspace session callback unavailable'
    );
  }
}
