import {
  UTS_ENDPOINTS,
  UTS_RUNTIME_DELEGATION_STS_SCOPE,
  UtsEnvironmentSchema,
} from '@kilocode/uts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import type { ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import type { WORKTREE_GRANT_PATH } from '@kilocode/worker-utils/worktree-runtime-grant';
import {
  SIDEBAR_GRANT_PATH,
  WorkspaceParentBindingSchema,
  type WorkspaceParentBinding,
} from '@kilocode/worker-utils/workspace-sidebar-grant';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import type { RuntimeAuthorization } from '@kilocode/worker-utils/runtime-authorization-contract';
import { TRPCError } from '@trpc/server';
import {
  CLOUD_AGENT_PARENT_AUTHORITY_DENIED,
  isWorkspaceAnchorMetadata,
} from './cloud-agent-authority.js';
import type { SessionMetadata } from './persistence/session-metadata.js';
import type { Env } from './types.js';

export async function callWorkspaceUtsGrant(
  env: Pick<Env, 'ENVIRONMENT' | 'STS'>,
  executionCtx: ServiceTokensExecutionContext | undefined,
  path: typeof WORKTREE_GRANT_PATH | typeof SIDEBAR_GRANT_PATH,
  body: unknown
): Promise<Response> {
  const unavailable = {
    code: 'SERVICE_UNAVAILABLE',
    message: 'Workspace authority is temporarily unavailable',
  } as const;
  const environment = UtsEnvironmentSchema.safeParse(env.ENVIRONMENT);
  if (!environment.success) throw new TRPCError(unavailable);
  const caller = await readStsToken(
    env.STS,
    { audience: 'uts', scope: UTS_RUNTIME_DELEGATION_STS_SCOPE },
    executionCtx
  );
  if (caller.kind !== 'token') throw new TRPCError(unavailable);
  let response: Response;
  try {
    response = await fetch(new URL(path, UTS_ENDPOINTS[environment.data].issuer), {
      method: 'POST',
      headers: { authorization: `Bearer ${caller.token}`, 'content-type': 'application/json' },
      // workerd rejects `redirect: 'error'`; a 3xx is not ok and fails closed below.
      redirect: 'manual',
      signal: AbortSignal.timeout(5_000),
      body: JSON.stringify(body),
    });
  } catch {
    throw new TRPCError(unavailable);
  }
  if (response.status === 403) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Workspace authority denied' });
  }
  if (!response.ok) throw new TRPCError(unavailable);
  return response;
}

// Only a workspace anchor that may start child sessions has a sidebar parent. Web attaches the
// admission to every browser prepare, so any other prepare (split, clone-only, no worktree)
// registers nothing and proceeds as before.
function isSidebarParentCandidate(metadata: SessionMetadata | null | undefined) {
  return (
    metadata?.allowSubagentSessions === true &&
    metadata.identity.botId === undefined &&
    isWorkspaceAnchorMetadata(metadata) &&
    Boolean(metadata.workspace?.worktreeId)
  );
}

type SidebarEnv = Pick<Env, 'ENVIRONMENT' | 'STS' | 'UTS_WORKSPACE_SIDEBAR_ACCEPT'>;

export async function acceptSidebarParent(
  env: SidebarEnv,
  ctx: ServiceTokensExecutionContext,
  admission: string | undefined,
  metadata: SessionMetadata,
  authorization: RuntimeAuthorization | undefined
): Promise<WorkspaceParentBinding | undefined> {
  if (admission === undefined || !isSidebarParentCandidate(metadata)) return undefined;
  if (
    env.UTS_WORKSPACE_SIDEBAR_ACCEPT !== 'true' ||
    !metadata.workspace?.worktreeId ||
    authorization?.state !== 'active'
  ) {
    throw new Error(CLOUD_AGENT_PARENT_AUTHORITY_DENIED);
  }
  const hex = await sha256Hex(`workspace-sidebar:${authorization.resourceId}:${authorization.id}`);
  const parent = WorkspaceParentBindingSchema.parse({
    grantId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`,
    authorizationId: authorization.id,
    workspaceSessionId: metadata.identity.sessionId,
    worktreeId: metadata.workspace.worktreeId,
    ownerId: metadata.identity.userId,
    organizationId: metadata.identity.orgId ?? null,
    deadline: Math.floor(Date.parse(authorization.delegationExpiresAt) / 1000),
  });
  await callWorkspaceUtsGrant(env, ctx, SIDEBAR_GRANT_PATH, {
    action: 'register',
    parent,
    admission,
  });
  return parent;
}

export async function replaySidebarParent(
  env: SidebarEnv,
  ctx: ServiceTokensExecutionContext,
  admission: string,
  metadata: SessionMetadata | null,
  authorization: RuntimeAuthorization | undefined,
  stored: unknown
): Promise<void> {
  if (!isSidebarParentCandidate(metadata)) return;
  const parent = WorkspaceParentBindingSchema.safeParse(stored);
  if (
    env.UTS_WORKSPACE_SIDEBAR_ACCEPT !== 'true' ||
    !parent.success ||
    authorization?.state !== 'active' ||
    parent.data.authorizationId !== authorization.id
  ) {
    throw new Error(CLOUD_AGENT_PARENT_AUTHORITY_DENIED);
  }
  await callWorkspaceUtsGrant(env, ctx, SIDEBAR_GRANT_PATH, {
    action: 'register',
    parent: parent.data,
    admission,
  });
}
