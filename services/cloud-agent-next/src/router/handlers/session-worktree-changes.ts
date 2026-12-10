import { effectiveHostedTenant } from '../../hosted-tenant.js';
import { withLogTags } from '../../logger.js';
import {
  readWorktreeChanges,
  readWorktreeFile,
  refreshWorktreeChanges,
} from '../../sandbox-session/session-rpc.js';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub.js';
import { requireCurrentSessionAccess } from '../../session-access.js';
import type { SessionId, TRPCContext } from '../../types.js';
import { protectedProcedure } from '../auth.js';
import {
  GetWorktreeChangesOutput,
  GetWorktreeFileOutput,
  RefreshWorktreeChangesOutput,
  WorktreeChangesInput,
  WorktreeFileInput,
} from '../schemas.js';

type ControlPlaneSessionStub = ReturnType<typeof getSandboxSessionStub>;

function expectedOrganizationId(ctx: TRPCContext): string | null | undefined {
  const tenant = effectiveHostedTenant(ctx);
  return tenant === undefined ? ctx.utsSessionReaderOrganizationId : tenant.organizationId;
}

/**
 * Runs a worktree-changes operation against the control-plane Session DO (with
 * a fresh stub per call).
 */
function worktreeChangesFor<T>(
  env: Parameters<typeof getSandboxSessionStub>[0],
  userId: string,
  sessionId: SessionId,
  operation: (getStub: () => ControlPlaneSessionStub) => Promise<T>
): Promise<T> {
  return operation(() => getSandboxSessionStub(env, userId, sessionId));
}

export function createSessionWorktreeChangesHandlers() {
  return {
    getWorktreeChanges: protectedProcedure
      .input(WorktreeChangesInput)
      .output(GetWorktreeChangesOutput)
      .query(({ input, ctx }) =>
        withLogTags({ source: 'getWorktreeChanges' }, async () => {
          await requireCurrentSessionAccess({
            env: ctx.env,
            kiloUserId: ctx.userId,
            cloudAgentSessionId: input.cloudAgentSessionId,
            expectedOrganizationId: expectedOrganizationId(ctx),
          });
          return worktreeChangesFor(
            ctx.env,
            ctx.userId,
            input.cloudAgentSessionId as SessionId,
            getStub => readWorktreeChanges(getStub())
          );
        })
      ),

    getWorktreeFile: protectedProcedure
      .input(WorktreeFileInput)
      .output(GetWorktreeFileOutput)
      .query(({ input, ctx }) =>
        withLogTags({ source: 'getWorktreeFile' }, async () => {
          await requireCurrentSessionAccess({
            env: ctx.env,
            kiloUserId: ctx.userId,
            cloudAgentSessionId: input.cloudAgentSessionId,
            expectedOrganizationId: expectedOrganizationId(ctx),
          });
          return worktreeChangesFor(
            ctx.env,
            ctx.userId,
            input.cloudAgentSessionId as SessionId,
            getStub =>
              readWorktreeFile(getStub(), {
                path: input.path,
                ...(input.scope === undefined ? {} : { scope: input.scope }),
                expectedRevision: input.expectedRevision,
              })
          );
        })
      ),

    refreshWorktreeChanges: protectedProcedure
      .input(WorktreeChangesInput)
      .output(RefreshWorktreeChangesOutput)
      .mutation(({ input, ctx }) =>
        withLogTags({ source: 'refreshWorktreeChanges' }, async () => {
          await requireCurrentSessionAccess({
            env: ctx.env,
            kiloUserId: ctx.userId,
            cloudAgentSessionId: input.cloudAgentSessionId,
            expectedOrganizationId: expectedOrganizationId(ctx),
          });
          return worktreeChangesFor(
            ctx.env,
            ctx.userId,
            input.cloudAgentSessionId as SessionId,
            getStub => refreshWorktreeChanges(getStub())
          );
        })
      ),
  };
}
