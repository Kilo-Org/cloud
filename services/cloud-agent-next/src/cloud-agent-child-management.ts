import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { CLOUD_AGENT_SELF_TARGET_ERROR_CODE } from '@kilocode/app-shared/cloud-agent-error';
import type { CloudAgentWorktreeId } from '@kilocode/session-ingest-contracts';
import {
  CLOUD_AGENT_STACK_TARGET_DENIED,
  cloudAgentAuthorityProcedureKind,
  cloudAgentAuthorityProcedures,
  validateCloudAgentAuthorityRequest,
  type CloudAgentAuthority,
} from '@kilocode/worker-utils/cloud-agent-authority';
import { workspaceArtifactDownloadPathError } from '@kilocode/worker-utils/cloud-agent-workspace-artifacts';
import { CLOUD_AGENT_PARENT_AUTHORITY_DENIED } from './cloud-agent-authority.js';
import { getWorkspaceStub } from './control-plane/workspace/workspace-stub.js';
import type { SessionMetadata } from './persistence/session-metadata.js';
import { readSessionMetadata } from './sandbox-session/session-rpc.js';
import { getSandboxSessionStub } from './sandbox-session/session-stub.js';
import { requireCurrentSessionAccess } from './session-access.js';
import type { Env } from './types.js';

const MANAGEMENT_PROCEDURES = {
  listChildSessions: { base: 'listChildSessions', kind: 'query' },
  getSession: { base: 'getSession', kind: 'query' },
  getMessageResult: { base: 'getMessageResult', kind: 'query' },
  getEgressAudit: { base: 'getEgressAudit', kind: 'query' },
  interruptSession: { base: 'interruptSession', kind: 'mutation' },
  sendMessageV2: { base: 'sendMessage', kind: 'mutation' },
  getSessionMessagesPage: { base: 'getSessionMessagesPage', kind: 'query' },
  getSessionToolPartDetail: { base: 'getSessionToolPartDetail', kind: 'query' },
  getPendingInteractions: { base: 'getPendingInteractions', kind: 'query' },
  answerQuestion: { base: 'answerQuestion', kind: 'mutation' },
  rejectQuestion: { base: 'rejectQuestion', kind: 'mutation' },
  listWorkspaceArtifacts: { base: 'listWorkspaceArtifacts', kind: 'query' },
  getWorkspaceArtifactDownloadUrl: { base: 'getWorkspaceArtifactDownloadUrl', kind: 'query' },
  cancelQueuedMessage: { base: 'cancelQueuedMessage', kind: 'mutation' },
  createWorktreeChat: { base: 'createWorktreeChat', kind: 'mutation' },
  syncWorktreeBranch: { base: 'syncWorktreeBranch', kind: 'mutation' },
  restackWorktreeBranch: { base: 'restackWorktreeBranch', kind: 'mutation' },
} as const;

export type CloudAgentManagementPath = keyof typeof MANAGEMENT_PROCEDURES;

export function isCloudAgentManagementPath(path: string): path is CloudAgentManagementPath {
  return Object.hasOwn(MANAGEMENT_PROCEDURES, path);
}

function forbidden(message: string): TRPCError {
  return new TRPCError({ code: 'FORBIDDEN', message });
}

/**
 * The workspace itself is not a management target, so this refusal is expected
 * rather than a defect. Its own client error code lets the web classify it
 * without matching the message, while a genuine cross-session refusal keeps its
 * own answer.
 */
function selfTargetForbidden(): TRPCError {
  return new TRPCError({
    code: 'FORBIDDEN',
    message: 'Cloud Agent target cannot be the parent session',
    cause: { error: CLOUD_AGENT_SELF_TARGET_ERROR_CODE, retryable: false },
  });
}

function targetFromRawInput(path: CloudAgentManagementPath, rawInput: unknown) {
  if (path === 'listChildSessions') return undefined;
  if (
    [
      'interruptSession',
      'getSessionMessagesPage',
      'getSessionToolPartDetail',
      'answerQuestion',
      'rejectQuestion',
      'cancelQueuedMessage',
    ].includes(path)
  ) {
    const parsed = z
      .object({ sessionId: z.string().min(1) })
      .passthrough()
      .safeParse(rawInput);
    return parsed.success ? { childSessionId: parsed.data.sessionId } : undefined;
  }
  const parsed = z
    .object({
      cloudAgentSessionId: z.string().min(1),
      expectedWorktreeId: z.string().min(1).optional(),
    })
    .passthrough()
    .safeParse(rawInput);
  return parsed.success
    ? {
        childSessionId: parsed.data.cloudAgentSessionId,
        ...(parsed.data.expectedWorktreeId === undefined
          ? {}
          : { expectedWorktreeId: parsed.data.expectedWorktreeId }),
      }
    : undefined;
}

async function assertParentAuthority(env: Env, authority: CloudAgentAuthority): Promise<void> {
  try {
    await getWorkspaceStub(env, authority.ownerId, authority.parentSessionId).assertAuthority(
      authority
    );
  } catch (error) {
    if (error instanceof Error && error.message.includes(CLOUD_AGENT_PARENT_AUTHORITY_DENIED)) {
      throw forbidden(CLOUD_AGENT_PARENT_AUTHORITY_DENIED);
    }
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Cloud Agent parent authority is temporarily unavailable',
      cause: { error: 'CLOUD_AGENT_PARENT_AUTHORITY_UNAVAILABLE', retryable: true },
    });
  }
}

async function readChildMetadata(
  env: Env,
  authority: CloudAgentAuthority,
  childSessionId: string
): Promise<SessionMetadata> {
  if (childSessionId === authority.parentSessionId) {
    throw selfTargetForbidden();
  }
  await requireCurrentSessionAccess({
    env,
    kiloUserId: authority.ownerId,
    cloudAgentSessionId: childSessionId,
    expectedOrganizationId: authority.organizationId,
  });
  const metadata = await readSessionMetadata(
    getSandboxSessionStub(env, authority.ownerId, childSessionId)
  );
  if (
    metadata === null ||
    metadata.identity.sessionId !== childSessionId ||
    metadata.identity.userId !== authority.ownerId ||
    (metadata.identity.orgId ?? null) !== authority.organizationId ||
    metadata.parentCloudAgentSessionId !== authority.parentSessionId
  ) {
    throw forbidden('Cloud Agent target is not a direct child of this parent');
  }
  return metadata;
}

export async function assertCloudAgentChildTarget(input: {
  env: Env;
  authority: CloudAgentAuthority;
  childSessionId: string;
  expectedWorktreeId?: string;
}): Promise<SessionMetadata> {
  const metadata = await readChildMetadata(input.env, input.authority, input.childSessionId);
  if (
    input.expectedWorktreeId !== undefined &&
    metadata.workspace?.worktreeId !== input.expectedWorktreeId
  ) {
    throw forbidden('Cloud Agent target worktree does not match');
  }
  return metadata;
}

export async function assertCloudAgentManagementRequest(input: {
  env: Env;
  authority: CloudAgentAuthority;
  userId?: string;
  authToken?: string;
  path: string;
  rawInput: unknown;
}): Promise<void> {
  if (
    input.authToken === undefined ||
    input.userId === undefined ||
    input.userId !== input.authority.ownerId
  ) {
    throw forbidden('Cloud Agent parent binding mismatch');
  }
  if (!isCloudAgentManagementPath(input.path)) {
    throw forbidden('Cloud Agent authority does not permit this procedure');
  }
  const spec = MANAGEMENT_PROCEDURES[input.path];
  const procedure =
    input.authority.organizationId === null
      ? `cloudAgentNext.${spec.base}`
      : `organizations.cloudAgentNext.${spec.base}`;
  if (
    !cloudAgentAuthorityProcedures(input.authority).includes(procedure) ||
    cloudAgentAuthorityProcedureKind(procedure) !== spec.kind
  ) {
    throw forbidden('Cloud Agent authority does not permit this procedure');
  }
  try {
    const request =
      input.path === 'createWorktreeChat'
        ? z
            .object({
              sourceCloudAgentSessionId: z.string(),
              operationKey: z.uuid(),
              kiloSessionId: z.string().optional(),
              kilocodeOrganizationId: z.string().optional(),
            })
            .parse(input.rawInput)
        : undefined;
    validateCloudAgentAuthorityRequest(
      input.authority,
      procedure,
      request
        ? {
            cloudAgentSessionId: request.sourceCloudAgentSessionId,
            operationKey: request.operationKey,
            kiloSessionId: request.kiloSessionId,
            organizationId: request.kilocodeOrganizationId,
          }
        : input.rawInput
    );
  } catch {
    throw forbidden('Cloud Agent management exceeds its authority');
  }
  // The credential and scope binding above already ran. Refuse a malformed
  // artifact path here, before the parent-authority lookup and the child
  // metadata read; every other procedure keeps its input parsing order.
  if (input.path === 'getWorkspaceArtifactDownloadUrl') {
    const reason = workspaceArtifactDownloadPathError(input.rawInput);
    if (reason !== undefined) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Invalid workspace artifact path (${reason})`,
      });
    }
  }
  await assertParentAuthority(input.env, input.authority);
  if (input.path === 'getSession') {
    const stack = z
      .object({
        cloudAgentSessionId: z.string(),
        stackOnWorktreeId: z.string().regex(/^worktree_/),
      })
      .safeParse(input.rawInput);
    if (stack.success) {
      await getWorkspaceStub(input.env, input.authority.ownerId, input.authority.parentSessionId)
        .assertStackTarget(input.authority, stack.data.stackOnWorktreeId)
        .catch(error => {
          throw forbidden(
            error instanceof Error && error.message === CLOUD_AGENT_STACK_TARGET_DENIED
              ? CLOUD_AGENT_STACK_TARGET_DENIED
              : CLOUD_AGENT_PARENT_AUTHORITY_DENIED
          );
        });
      await requireCurrentSessionAccess({
        env: input.env,
        kiloUserId: input.authority.ownerId,
        cloudAgentSessionId: stack.data.cloudAgentSessionId,
        expectedOrganizationId: input.authority.organizationId,
      });
      const metadata = await readSessionMetadata(
        getSandboxSessionStub(input.env, input.authority.ownerId, stack.data.cloudAgentSessionId)
      );
      if (metadata?.workspace?.worktreeId !== stack.data.stackOnWorktreeId)
        throw forbidden('Stack source chat does not belong to the target workspace');
      return;
    }
  }
  const target =
    input.path === 'createWorktreeChat'
      ? {
          childSessionId: z.object({ sourceCloudAgentSessionId: z.string() }).parse(input.rawInput)
            .sourceCloudAgentSessionId,
        }
      : targetFromRawInput(input.path, input.rawInput);
  if (target === undefined) {
    if (input.path === 'listChildSessions') return;
    throw forbidden('Cloud Agent management target is invalid');
  }
  // Workspace authority validation above checks the stored setup claim.
  if (
    input.path === 'getEgressAudit' &&
    input.authority.environmentSetup !== undefined &&
    target.childSessionId === input.authority.parentSessionId
  ) {
    return;
  }
  await assertCloudAgentChildTarget({
    env: input.env,
    authority: input.authority,
    ...target,
  });
}

export async function listCloudAgentChildSessions(input: {
  env: Env;
  authority: CloudAgentAuthority;
  limit: number;
  cursor?: string;
}): Promise<{
  sessions: Array<{
    cloudAgentSessionId: string;
    initialMessageId?: string;
    worktreeId?: CloudAgentWorktreeId;
  }>;
  nextCursor?: string;
}> {
  const page = await getWorkspaceStub(
    input.env,
    input.authority.ownerId,
    input.authority.parentSessionId
  ).listChildren({
    limit: input.limit,
    ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
  });
  const sessions: Array<{
    cloudAgentSessionId: string;
    initialMessageId?: string;
    worktreeId?: CloudAgentWorktreeId;
  }> = [];
  for (const entry of page.sessions) {
    let metadata: SessionMetadata;
    try {
      metadata = await assertCloudAgentChildTarget({
        env: input.env,
        authority: input.authority,
        childSessionId: entry.cloudAgentSessionId,
      });
    } catch (error) {
      if (
        error instanceof TRPCError &&
        (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND')
      ) {
        continue;
      }
      throw error;
    }
    sessions.push({
      cloudAgentSessionId: entry.cloudAgentSessionId,
      ...(metadata.initialMessage?.id === undefined
        ? {}
        : { initialMessageId: metadata.initialMessage.id }),
      ...(metadata.workspace?.worktreeId === undefined
        ? {}
        : { worktreeId: metadata.workspace.worktreeId }),
    });
  }
  return {
    sessions,
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
  };
}
