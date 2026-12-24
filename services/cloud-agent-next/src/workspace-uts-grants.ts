import { stsBrokerProof, type StsBrokerEnv } from './secrets.js';
import {
  UTS_ENDPOINTS,
  UTS_RUNTIME_DELEGATION_STS_SCOPE,
  UtsEnvironmentSchema,
} from '@kilocode/uts-contracts';
import { fetchWithTimeout, withTimeoutSignal } from '@kilocode/worker-utils';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import {
  WORKER_ATTEMPT_TIMEOUT_MS,
  type ServiceTokensExecutionContext,
} from '@kilocode/service-token-client';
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

const DEFAULT_WORKSPACE_UTS_GRANT_TIMEOUT_MS = 5_000;

export type WorkspaceUtsGrantCallOptions = {
  /** Budget for the UTS request once an STS token is held; the STS mint keeps its own window. */
  timeoutMs?: number;
  signal?: AbortSignal;
};

/**
 * Drops an unread response body without letting a stalled or rejecting cancel stall or alter the
 * caller's error path.
 */
export function cancelUnreadResponseBody(response: Response): void {
  try {
    void response.body?.cancel().catch(() => undefined);
  } catch {
    // Body cancellation is best-effort teardown and must not alter the caller's outcome.
  }
}

export async function callWorkspaceUtsGrant(
  env: Pick<Env, 'ENVIRONMENT' | 'STS'> & StsBrokerEnv,
  executionCtx: ServiceTokensExecutionContext | undefined,
  path: typeof WORKTREE_GRANT_PATH | typeof SIDEBAR_GRANT_PATH,
  body: unknown,
  options?: WorkspaceUtsGrantCallOptions
): Promise<Response> {
  const unavailable = {
    code: 'SERVICE_UNAVAILABLE',
    message: 'Workspace authority is temporarily unavailable',
  } as const;
  const environment = UtsEnvironmentSchema.safeParse(env.ENVIRONMENT);
  if (!environment.success) throw new TRPCError(unavailable);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_WORKSPACE_UTS_GRANT_TIMEOUT_MS;
  const callerSignal = options?.signal;
  if (callerSignal?.aborted) throw new TRPCError(unavailable);
  // STS may need its full client attempt window to mint on a cold object, so the UTS fetch
  // deadline starts once a token is held. The caller signal still caps both steps.
  let mintAborted = false;
  const caller = await withTimeoutSignal(
    WORKER_ATTEMPT_TIMEOUT_MS,
    async signal => {
      const read = await readStsToken(
        env.STS,
        { audience: 'uts', scope: UTS_RUNTIME_DELEGATION_STS_SCOPE },
        executionCtx,
        { brokerProof: stsBrokerProof(env), signal }
      );
      mintAborted = signal.aborted;
      return read;
    },
    callerSignal
  );
  if (callerSignal?.aborted || mintAborted || caller.kind !== 'token') {
    throw new TRPCError(unavailable);
  }
  if (timeoutMs <= 0) throw new TRPCError(unavailable);
  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetch,
      new URL(path, UTS_ENDPOINTS[environment.data].issuer),
      {
        method: 'POST',
        headers: { authorization: `Bearer ${caller.token}`, 'content-type': 'application/json' },
        // workerd rejects `redirect: 'error'`; a 3xx is not ok and fails closed below.
        redirect: 'manual',
        body: JSON.stringify(body),
      },
      timeoutMs,
      callerSignal
    );
  } catch {
    throw new TRPCError(unavailable);
  }
  if (response.status === 403) {
    cancelUnreadResponseBody(response);
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Workspace authority denied' });
  }
  if (!response.ok) {
    cancelUnreadResponseBody(response);
    throw new TRPCError(unavailable);
  }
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

type SidebarEnv = Pick<Env, 'ENVIRONMENT' | 'STS'> & StsBrokerEnv;

export async function acceptSidebarParent(
  env: SidebarEnv,
  ctx: ServiceTokensExecutionContext,
  admission: string | undefined,
  metadata: SessionMetadata,
  authorization: RuntimeAuthorization | undefined,
  options?: WorkspaceUtsGrantCallOptions
): Promise<WorkspaceParentBinding | undefined> {
  if (admission === undefined || !isSidebarParentCandidate(metadata)) return undefined;
  if (!metadata.workspace?.worktreeId || authorization?.state !== 'active') {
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
  const response = await callWorkspaceUtsGrant(
    env,
    ctx,
    SIDEBAR_GRANT_PATH,
    { action: 'register', parent, admission },
    options
  );
  cancelUnreadResponseBody(response);
  return parent;
}

export async function replaySidebarParent(
  env: SidebarEnv,
  ctx: ServiceTokensExecutionContext,
  admission: string,
  metadata: SessionMetadata | null,
  authorization: RuntimeAuthorization | undefined,
  stored: unknown,
  options?: WorkspaceUtsGrantCallOptions
): Promise<void> {
  if (!isSidebarParentCandidate(metadata)) return;
  const parent = WorkspaceParentBindingSchema.safeParse(stored);
  if (
    !parent.success ||
    authorization?.state !== 'active' ||
    parent.data.authorizationId !== authorization.id
  ) {
    throw new Error(CLOUD_AGENT_PARENT_AUTHORITY_DENIED);
  }
  const response = await callWorkspaceUtsGrant(
    env,
    ctx,
    SIDEBAR_GRANT_PATH,
    { action: 'register', parent: parent.data, admission },
    options
  );
  cancelUnreadResponseBody(response);
}
