import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { CLOUD_AGENT_SELF_TARGET_ERROR_CODE } from '@kilocode/app-shared/cloud-agent-error';
import {
  cloudAgentWorktreeIdSchema,
  type CloudAgentWorktreeId,
} from '@kilocode/session-ingest-contracts';
import {
  CLOUD_AGENT_STACK_TARGET_DENIED,
  cloudAgentAuthorityProcedureKind,
  cloudAgentAuthorityProcedures,
  cloudAgentManagementProcedures,
  validateCloudAgentAuthorityRequest,
  type CloudAgentAuthority,
  type CloudAgentManagementPath,
} from '@kilocode/worker-utils/cloud-agent-authority';
import { workspaceArtifactDownloadPathError } from '@kilocode/worker-utils/cloud-agent-workspace-artifacts';
import { CLOUD_AGENT_PARENT_AUTHORITY_DENIED } from './cloud-agent-authority.js';
import type { WorkspaceChildPage } from './control-plane/workspace/workspace-do.js';
import { getWorkspaceStub } from './control-plane/workspace/workspace-stub.js';
import { logger } from './logger.js';
import type { SessionMetadata } from './persistence/session-metadata.js';
import { readSessionMetadata } from './sandbox-session/session-rpc.js';
import { getSandboxSessionStub } from './sandbox-session/session-stub.js';
import { requireCurrentSessionAccess, resolveCurrentSessionsAccess } from './session-access.js';
import { canonicalOrganizationIdSchema, sameOrganizationId } from './shared/organization-id.js';
import type { Env, ValidatedSessionAccess } from './types.js';

export type { CloudAgentManagementPath };

export function isCloudAgentManagementPath(path: string): path is CloudAgentManagementPath {
  return Object.hasOwn(cloudAgentManagementProcedures, path);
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

function mapParentAuthorityError(error: unknown): TRPCError {
  if (error instanceof Error && error.message.includes(CLOUD_AGENT_PARENT_AUTHORITY_DENIED)) {
    return forbidden(CLOUD_AGENT_PARENT_AUTHORITY_DENIED);
  }
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Cloud Agent parent authority is temporarily unavailable',
    cause: { error: 'CLOUD_AGENT_PARENT_AUTHORITY_UNAVAILABLE', retryable: true },
  });
}

async function assertParentAuthority(env: Env, authority: CloudAgentAuthority): Promise<void> {
  try {
    await getWorkspaceStub(env, authority.ownerId, authority.parentSessionId).assertAuthority(
      authority
    );
  } catch (error) {
    throw mapParentAuthorityError(error);
  }
}

async function assertStackTarget(
  env: Env,
  authority: CloudAgentAuthority,
  stackOnWorktreeId: string
): Promise<void> {
  try {
    await getWorkspaceStub(env, authority.ownerId, authority.parentSessionId).assertStackTarget(
      authority,
      stackOnWorktreeId
    );
  } catch (error) {
    if (error instanceof Error && error.message === CLOUD_AGENT_STACK_TARGET_DENIED) {
      throw forbidden(CLOUD_AGENT_STACK_TARGET_DENIED);
    }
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

async function verifyChildTarget(input: {
  env: Env;
  authority: CloudAgentAuthority;
  childSessionId: string;
  expectedWorktreeId?: string;
}): Promise<{ metadata: SessionMetadata; sessionAccess: ValidatedSessionAccess }> {
  if (input.childSessionId === input.authority.parentSessionId) {
    throw selfTargetForbidden();
  }
  const [sessionAccessResult, metadataResult] = await Promise.allSettled([
    requireCurrentSessionAccess({
      env: input.env,
      kiloUserId: input.authority.ownerId,
      cloudAgentSessionId: input.childSessionId,
      expectedOrganizationId: input.authority.organizationId,
    }),
    readSessionMetadata(
      getSandboxSessionStub(input.env, input.authority.ownerId, input.childSessionId)
    ),
  ]);
  if (sessionAccessResult.status === 'rejected') throw sessionAccessResult.reason;
  if (metadataResult.status === 'rejected') throw metadataResult.reason;
  const metadata = metadataResult.value;
  if (
    metadata === null ||
    metadata.identity.sessionId !== input.childSessionId ||
    metadata.identity.userId !== input.authority.ownerId ||
    !sameOrganizationId(metadata.identity.orgId, input.authority.organizationId) ||
    metadata.parentCloudAgentSessionId !== input.authority.parentSessionId
  ) {
    throw forbidden('Cloud Agent target is not a direct child of this parent');
  }
  if (
    input.expectedWorktreeId !== undefined &&
    metadata.workspace?.worktreeId !== input.expectedWorktreeId
  ) {
    throw forbidden('Cloud Agent target worktree does not match');
  }
  return {
    metadata,
    sessionAccess: {
      ...sessionAccessResult.value,
      kiloUserId: input.authority.ownerId,
      cloudAgentSessionId: input.childSessionId,
      organizationId: input.authority.organizationId,
      sessionMetadata: metadata,
    },
  };
}

export async function assertCloudAgentChildTarget(input: {
  env: Env;
  authority: CloudAgentAuthority;
  childSessionId: string;
  expectedWorktreeId?: string;
}): Promise<SessionMetadata> {
  return (await verifyChildTarget(input)).metadata;
}

export async function assertCloudAgentManagementRequest(input: {
  env: Env;
  authority: CloudAgentAuthority;
  userId?: string;
  authToken?: string;
  path: string;
  rawInput: unknown;
}): Promise<ValidatedSessionAccess | undefined> {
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
  const spec = cloudAgentManagementProcedures[input.path];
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
              kilocodeOrganizationId: canonicalOrganizationIdSchema.optional(),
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
  if (input.path === 'getSession') {
    const stack = z
      .object({
        cloudAgentSessionId: z.string(),
        stackOnWorktreeId: z.string().regex(/^worktree_/),
      })
      .safeParse(input.rawInput);
    if (stack.success) {
      const [stackResult, sessionAccessResult, metadataResult] = await Promise.allSettled([
        assertStackTarget(input.env, input.authority, stack.data.stackOnWorktreeId),
        requireCurrentSessionAccess({
          env: input.env,
          kiloUserId: input.authority.ownerId,
          cloudAgentSessionId: stack.data.cloudAgentSessionId,
          expectedOrganizationId: input.authority.organizationId,
        }),
        readSessionMetadata(
          getSandboxSessionStub(input.env, input.authority.ownerId, stack.data.cloudAgentSessionId)
        ),
      ]);
      if (stackResult.status === 'rejected') throw stackResult.reason;
      if (sessionAccessResult.status === 'rejected') throw sessionAccessResult.reason;
      if (metadataResult.status === 'rejected') throw metadataResult.reason;
      if (metadataResult.value?.workspace?.worktreeId !== stack.data.stackOnWorktreeId) {
        throw forbidden('Stack source chat does not belong to the target workspace');
      }
      return {
        ...sessionAccessResult.value,
        kiloUserId: input.authority.ownerId,
        cloudAgentSessionId: stack.data.cloudAgentSessionId,
        organizationId: input.authority.organizationId,
      };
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
    if (input.path === 'listChildSessions') return undefined;
    await assertParentAuthority(input.env, input.authority);
    throw forbidden('Cloud Agent management target is invalid');
  }
  // Workspace authority validation above checks the stored setup claim.
  if (
    input.path === 'getEgressAudit' &&
    input.authority.environmentSetup !== undefined &&
    target.childSessionId === input.authority.parentSessionId
  ) {
    await assertParentAuthority(input.env, input.authority);
    return undefined;
  }
  const [authorityResult, targetResult] = await Promise.allSettled([
    assertParentAuthority(input.env, input.authority),
    verifyChildTarget({
      env: input.env,
      authority: input.authority,
      ...target,
    }),
  ]);
  if (authorityResult.status === 'rejected') throw authorityResult.reason;
  if (targetResult.status === 'rejected') throw targetResult.reason;
  return targetResult.value.sessionAccess;
}

type ListedChildSession = {
  cloudAgentSessionId: string;
  initialMessageId?: string;
  worktreeId?: CloudAgentWorktreeId;
};

export async function listCloudAgentChildSessions(input: {
  env: Env;
  authority: CloudAgentAuthority;
  limit: number;
  cursor?: string;
}): Promise<{
  sessions: ListedChildSession[];
  nextCursor?: string;
}> {
  const workspace = getWorkspaceStub(
    input.env,
    input.authority.ownerId,
    input.authority.parentSessionId
  );
  let page: WorkspaceChildPage;
  try {
    page = await workspace.listChildren({
      authority: input.authority,
      limit: input.limit,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
  } catch (error) {
    throw mapParentAuthorityError(error);
  }
  const pageResult = (sessions: ListedChildSession[]) => ({
    sessions,
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
  });
  const candidates = page.sessions.filter(
    entry => entry.cloudAgentSessionId !== input.authority.parentSessionId
  );
  if (candidates.length === 0) return pageResult([]);

  const uniqueSessionIds = [...new Set(candidates.map(entry => entry.cloudAgentSessionId))];
  const verifiedSessionIds = new Set(
    candidates
      .filter(entry => entry.lineageVerified === true)
      .map(entry => entry.cloudAgentSessionId)
  );
  const unverifiedSessionIds = uniqueSessionIds.filter(
    sessionId => !verifiedSessionIds.has(sessionId)
  );
  const metadataPromises = new Map(
    unverifiedSessionIds.map(sessionId => [
      sessionId,
      (async () =>
        readSessionMetadata(
          getSandboxSessionStub(input.env, input.authority.ownerId, sessionId)
        ))(),
    ])
  );
  const metadataResultsPromise = Promise.allSettled([...metadataPromises.values()]);
  const accessPromise = resolveCurrentSessionsAccess({
    env: input.env,
    kiloUserId: input.authority.ownerId,
    cloudAgentSessionIds: uniqueSessionIds,
    expectedOrganizationId: input.authority.organizationId,
  });
  const [accessResult] = await Promise.allSettled([accessPromise]);
  if (accessResult.status === 'rejected') throw accessResult.reason;
  const metadataResults = await metadataResultsPromise;
  const accessible = accessResult.value;
  const metadataBySessionId = new Map<string, PromiseSettledResult<SessionMetadata | null>>();
  unverifiedSessionIds.forEach((sessionId, index) => {
    const result = metadataResults[index];
    if (result !== undefined) metadataBySessionId.set(sessionId, result);
  });

  const sessions: ListedChildSession[] = [];
  const newlyVerified = new Map<string, ListedChildSession>();
  for (const entry of candidates) {
    if (!accessible.has(entry.cloudAgentSessionId)) continue;
    if (entry.lineageVerified === true) {
      const worktreeId =
        entry.worktreeId === undefined
          ? undefined
          : cloudAgentWorktreeIdSchema.safeParse(entry.worktreeId);
      sessions.push({
        cloudAgentSessionId: entry.cloudAgentSessionId,
        ...(entry.initialMessageId === undefined
          ? {}
          : { initialMessageId: entry.initialMessageId }),
        ...(worktreeId?.success ? { worktreeId: worktreeId.data } : {}),
      });
      continue;
    }
    const metadataResult = metadataBySessionId.get(entry.cloudAgentSessionId);
    if (metadataResult === undefined) continue;
    if (metadataResult.status === 'rejected') {
      const error: unknown = metadataResult.reason;
      if (
        error instanceof TRPCError &&
        (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND')
      ) {
        continue;
      }
      throw error;
    }
    const metadata = metadataResult.value;
    if (
      metadata === null ||
      metadata.identity.sessionId !== entry.cloudAgentSessionId ||
      metadata.identity.userId !== input.authority.ownerId ||
      !sameOrganizationId(metadata.identity.orgId, input.authority.organizationId) ||
      metadata.parentCloudAgentSessionId !== input.authority.parentSessionId
    ) {
      continue;
    }
    const listed: ListedChildSession = {
      cloudAgentSessionId: entry.cloudAgentSessionId,
      ...(metadata.initialMessage?.id === undefined
        ? {}
        : { initialMessageId: metadata.initialMessage.id }),
      ...(metadata.workspace?.worktreeId === undefined
        ? {}
        : { worktreeId: metadata.workspace.worktreeId }),
    };
    sessions.push(listed);
    newlyVerified.set(entry.cloudAgentSessionId, listed);
  }
  if (newlyVerified.size > 0) {
    try {
      await workspace.recordVerifiedChildren({
        authority: input.authority,
        children: [...newlyVerified.values()],
      });
    } catch {
      logger
        .withFields({
          workspaceSessionId: input.authority.parentSessionId,
          childCount: newlyVerified.size,
        })
        .warn('Failed to persist verified child lineage');
    }
  }
  return pageResult(sessions);
}
