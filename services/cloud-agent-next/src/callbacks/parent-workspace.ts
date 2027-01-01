import { TRPCError } from '@trpc/server';
import * as contracts from '@kilocode/session-ingest-contracts';
import { PARENT_WORKSPACE_CALLBACK_URL } from '@kilocode/worker-utils/cloud-agent-authority';
import {
  formatChildQuestionCallbackMetadataPrompt,
  formatChildSessionCallbackMetadataPrompt,
} from '@kilocode/worker-utils/cloud-agent-child-callback';
import { sha256Hex } from '@kilocode/worker-utils';
import { isCanonicalMessageId } from '../session/message-id.js';
import * as conflicts from '../session/session-conflict.js';
import { getWorkspaceStub } from '../control-plane/workspace/workspace-stub.js';
import { createWorkspaceCallbackSession } from '../router/handlers/session-worktree.js';
import type { Env } from '../types.js';
import { classifyCallbackError, type DeliveryResult } from './delivery.js';
import { callbackResultInfo, resolveCallbackChildLineage } from './parent-session.js';
import type { CallbackQueueJob, ExecutionCallbackPayload } from './types.js';

function uuidFromHex(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(
    17,
    20
  )}-${hex.slice(20, 32)}`;
}

export async function callbackWorkspaceSessionIds(
  userId: string,
  payload: Pick<ExecutionCallbackPayload, 'sessionId' | 'messageId'>,
  messageId: string
): Promise<{ operationKey: string; siblingSessionId: string }> {
  const base = `${userId}:${payload.sessionId}:${payload.messageId}:${messageId}`;
  const [operationHex, sessionHex] = await Promise.all([
    sha256Hex(`callback-workspace-operation:${base}`),
    sha256Hex(`callback-workspace-session:${base}`),
  ]);
  return {
    operationKey: uuidFromHex(operationHex),
    siblingSessionId: `${contracts.CONTROL_PLANE_SESSION_PREFIX}${uuidFromHex(sessionHex)}`,
  };
}

export function parentWorkspaceCallbackPrompt(
  payload: ExecutionCallbackPayload,
  destinationSessionId: string
): string {
  return formatChildSessionCallbackMetadataPrompt({
    ...callbackResultInfo(payload),
    callbackSessionId: destinationSessionId,
  });
}

/** Creates a new chat in the parent workspace using the child result as its first message. */
export async function deliverParentWorkspaceCallback(
  env: Env,
  job: CallbackQueueJob,
  attempts: number
): Promise<DeliveryResult> {
  const source = job.parentSession;
  const interaction = 'type' in job;
  if (
    job.target.url !== PARENT_WORKSPACE_CALLBACK_URL ||
    !source?.userId ||
    !isCanonicalMessageId(source.messageId) ||
    !contracts.isControlPlaneSessionId(job.payload.cloudAgentSessionId) ||
    (!interaction && job.payload.sessionId !== job.payload.cloudAgentSessionId)
  ) {
    return { type: 'failed', error: 'Invalid parent workspace callback' };
  }

  try {
    // The deterministic destination ids depend only on the validated payload, so
    // derive them while the child lineage is read. Keep awaiting lineage first so
    // an invalid lineage still wins over an id derivation failure.
    const idsLookup = callbackWorkspaceSessionIds(
      source.userId,
      interaction
        ? { sessionId: job.payload.cloudAgentSessionId, messageId: job.payload.question.id }
        : job.payload,
      source.messageId
    ).then(
      ids => ({ ok: true as const, ids }),
      (error: unknown) => ({ ok: false as const, error })
    );
    const lineage = await resolveCallbackChildLineage(
      env,
      source.userId,
      job.payload.cloudAgentSessionId
    );
    const idsResult = await idsLookup;
    if (!idsResult.ok) throw idsResult.error;
    const { operationKey, siblingSessionId } = idsResult.ids;
    const delegated = await getWorkspaceStub(
      env,
      source.userId,
      lineage.workspaceSessionId
    ).authorizeChat({
      chatSessionId: siblingSessionId,
      expectedOrganizationId: lineage.organizationId,
    });
    const workspaceId = contracts.cloudAgentWorktreeIdSchema.safeParse(delegated.worktreeId).data;
    if (workspaceId === undefined) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Parent workspace callback denied' });
    }
    const runtimeAuthorization = {
      token: delegated.token,
      tokens: delegated.tokens,
      seal: delegated.seal,
    };
    const created = await createWorkspaceCallbackSession({
      env,
      userId: source.userId,
      authToken: runtimeAuthorization.token,
      organizationId: delegated.organizationId ?? undefined,
      workspaceId,
      operationKey,
      siblingSessionId,
      messageId: source.messageId,
      prompt: interaction
        ? formatChildQuestionCallbackMetadataPrompt(job.payload)
        : parentWorkspaceCallbackPrompt(job.payload, siblingSessionId),
      title: `${interaction ? 'Child question' : 'Child result'} ${job.payload.cloudAgentSessionId.slice(-8)}`,
      runtimeAuthorization,
      verifiedDelegation: {
        ownerId: source.userId,
        organizationId: delegated.organizationId ?? null,
      },
    });
    if (created.cloudAgentSessionId !== siblingSessionId) {
      throw conflicts.sessionConflict(conflicts.CALLBACK_WORKSPACE_SESSION_MISMATCH_MESSAGE);
    }
    return { type: 'success' };
  } catch (error) {
    return classifyCallbackError(
      error,
      job.payload,
      attempts,
      'Parent workspace callback unavailable',
      conflicts.isPermanentWorkspaceSessionConflict(error)
    );
  }
}
