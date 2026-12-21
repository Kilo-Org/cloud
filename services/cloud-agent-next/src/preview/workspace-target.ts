import { assertWorkspaceEntitled, sandboxV1Enabled } from '../v1/admission.js';
import { V1Failure } from '../v1/errors.js';
import { requireSandbox } from '../v1/workspaces.js';
import {
  cloudAgentWorktreeIdSchema,
  type CloudAgentWorkspaceSummary,
} from '@kilocode/session-ingest-contracts';
import { TRPCError } from '@trpc/server';
import type {
  PreviewSandboxScope,
  ResolvedPreviewTarget,
} from '../control-plane/sandbox/preview-target.js';
import type {} from '../persistence/session-metadata.js';
import { isTerminalSessionEligible } from '../terminal/access.js';
import { getSandboxControlStub } from '../sandbox-control/stub.js';
import { readSessionMetadata } from '../sandbox-session/session-rpc.js';
import { getSandboxSessionStub } from '../sandbox-session/session-stub.js';
import type { Env } from '../types.js';
import { sessionIngest } from '../session-ingest-auth.js';

type WorkspacePreviewRequest = {
  env: Env;
  kiloUserId: string;
  worktreeId: string;
  expectedOrganizationId: string | null;
  workspace?: CloudAgentWorkspaceSummary;
};

export async function requireCurrentWorkspaceAccess(
  request: WorkspacePreviewRequest
): Promise<CloudAgentWorkspaceSummary> {
  const worktreeId = cloudAgentWorktreeIdSchema.parse(request.worktreeId);
  let workspace: CloudAgentWorkspaceSummary | null;
  try {
    workspace = await sessionIngest(request.env).getCloudAgentWorkspace({
      kiloUserId: request.kiloUserId,
      workspaceId: worktreeId,
      sessionLimit: 1,
    });
  } catch {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Workspace access is temporarily unavailable',
    });
  }
  if (
    workspace === null ||
    workspace.workspaceId !== worktreeId ||
    workspace.userId !== request.kiloUserId ||
    workspace.organizationId !== request.expectedOrganizationId ||
    workspace.deletionState !== 'active'
  ) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Workspace access denied' });
  }
  return workspace;
}

export type ResolvedWorkspacePreviewSandbox =
  | { status: 'ok'; sandboxId: string; scope: PreviewSandboxScope }
  | { status: 'not_running' | 'not_ready' | 'ineligible' };

export async function resolveWorkspacePreviewSandbox(
  request: WorkspacePreviewRequest
): Promise<ResolvedWorkspacePreviewSandbox> {
  const workspace = request.workspace ?? (await requireCurrentWorkspaceAccess(request));
  const scope: PreviewSandboxScope = {
    ownerId: request.kiloUserId,
    organizationId: request.expectedOrganizationId,
    scopeId: workspace.workspaceId,
  };
  const principal = { userId: request.kiloUserId, orgId: request.expectedOrganizationId };
  if (workspace.sandboxV1 === true) {
    if (!sandboxV1Enabled(request.env, principal)) return { status: 'not_running' };
    try {
      const handle = await requireSandbox(request.env, { principal }, workspace.workspaceId);
      if (handle.status !== 'running') return { status: 'not_running' };
      await assertWorkspaceEntitled(request.env, principal, handle.runtime?.workspace ?? null);
      return { status: 'ok', sandboxId: handle.sandboxId, scope };
    } catch (error) {
      if (error instanceof V1Failure && error.status === 403)
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Workspace access denied' });
      if (error instanceof V1Failure && (error.status === 404 || error.status === 409))
        return { status: 'not_running' };
      throw error;
    }
  }
  const root = workspace.sessions[0];
  if (root === undefined) return { status: 'not_running' };
  const metadata = await readSessionMetadata(
    getSandboxSessionStub(request.env, request.kiloUserId, root.cloudAgentSessionId)
  );
  if (metadata === null) return { status: 'not_ready' };
  if (
    root.workspaceId !== workspace.workspaceId ||
    root.userId !== request.kiloUserId ||
    root.organizationId !== request.expectedOrganizationId ||
    metadata.identity.sessionId !== root.cloudAgentSessionId ||
    metadata.auth.kiloSessionId !== root.kiloSessionId ||
    metadata.identity.userId !== request.kiloUserId ||
    (metadata.identity.orgId ?? null) !== request.expectedOrganizationId ||
    metadata.workspace?.worktreeId !== workspace.workspaceId
  ) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Workspace placement mismatch' });
  }
  if (!isTerminalSessionEligible(metadata)) return { status: 'ineligible' };
  const sandboxId = metadata.workspace.sandboxId;
  if (!sandboxId) return { status: 'not_running' };
  return { status: 'ok', sandboxId, scope };
}

export async function resolveWorkspacePreviewTarget(
  request: WorkspacePreviewRequest
): Promise<ResolvedPreviewTarget> {
  const resolved = await resolveWorkspacePreviewSandbox(request);
  if (resolved.status !== 'ok') return resolved;
  return getSandboxControlStub(request.env, resolved.sandboxId).previewTarget(resolved.scope);
}
