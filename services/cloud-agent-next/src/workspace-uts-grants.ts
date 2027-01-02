import { stsBrokerProof, type StsBrokerEnv } from './secrets.js';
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
import { withTimeoutSignal } from '@kilocode/worker-utils';
import { TRPCError } from '@trpc/server';
import {
  CLOUD_AGENT_PARENT_AUTHORITY_DENIED,
  isWorkspaceAnchorMetadata,
} from './cloud-agent-authority.js';
import type { SessionMetadata } from './persistence/session-metadata.js';
import type { Env } from './types.js';

const WORKSPACE_GRANT_TIMEOUT_MS = 5_000;

/**
 * Releases a response body nobody will read without waiting for it. Cancellation is best effort:
 * a refusal must never replace the result or error the caller already has.
 */
export function discardResponseBody(response: Response): void {
  const body = response.body;
  if (body === null || response.bodyUsed || body.locked) return;
  try {
    void body.cancel().catch(() => undefined);
  } catch {
    // The stream may already be locked or errored; there is nothing left to release.
  }
}

export async function callWorkspaceUtsGrant(
  env: Pick<Env, 'ENVIRONMENT' | 'STS'> & StsBrokerEnv,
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
  // One budget covers minting the service token and receiving the grant response headers. It is
  // cleared as soon as that settles: callers run their atomic authority guard before consuming the
  // body, and the response body must not be aborted if that guard or the parse takes past 5 s.
  let response: Response;
  try {
    response = await withTimeoutSignal(WORKSPACE_GRANT_TIMEOUT_MS, async signal => {
      const caller = await readStsToken(
        env.STS,
        { audience: 'uts', scope: UTS_RUNTIME_DELEGATION_STS_SCOPE },
        executionCtx,
        { brokerProof: stsBrokerProof(env), signal }
      );
      if (caller.kind !== 'token' || signal.aborted) throw new TRPCError(unavailable);
      const grantResponse = await fetch(new URL(path, UTS_ENDPOINTS[environment.data].issuer), {
        method: 'POST',
        headers: { authorization: `Bearer ${caller.token}`, 'content-type': 'application/json' },
        // workerd rejects `redirect: 'error'`; a 3xx is not ok and fails closed below.
        redirect: 'manual',
        signal,
        body: JSON.stringify(body),
      });
      if (signal.aborted) {
        discardResponseBody(grantResponse);
        throw new TRPCError(unavailable);
      }
      return grantResponse;
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw new TRPCError(unavailable);
  }
  if (response.status === 403) {
    discardResponseBody(response);
    throw new TRPCError({ code: 'FORBIDDEN', message: CLOUD_AGENT_PARENT_AUTHORITY_DENIED });
  }
  if (!response.ok) {
    discardResponseBody(response);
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
  authorization: RuntimeAuthorization | undefined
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
  discardResponseBody(
    await callWorkspaceUtsGrant(env, ctx, SIDEBAR_GRANT_PATH, {
      action: 'register',
      parent,
      admission,
    })
  );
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
    !parent.success ||
    authorization?.state !== 'active' ||
    parent.data.authorizationId !== authorization.id
  ) {
    throw new Error(CLOUD_AGENT_PARENT_AUTHORITY_DENIED);
  }
  discardResponseBody(
    await callWorkspaceUtsGrant(env, ctx, SIDEBAR_GRANT_PATH, {
      action: 'register',
      parent: parent.data,
      admission,
    })
  );
}
