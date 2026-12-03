import { SidebarOperationSchema } from '@kilocode/worker-utils/workspace-sidebar-grant';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { CLOUD_AGENT_PARENT_AUTHORITY_DENIED } from '../../cloud-agent-authority.js';
import { assertCloudAgentChildTarget } from '../../cloud-agent-child-management.js';
import { getWorkspaceStub } from '../../control-plane/workspace/workspace-stub.js';
import { withDORetry } from '../../utils/do-retry.js';
import { t } from '../auth.js';

export const authorizeWorkspaceSidebar = t.procedure
  .input(
    z.strictObject({
      operation: SidebarOperationSchema,
      proof: z.string().min(1).max(8192).optional(),
    })
  )
  .mutation(async ({ input, ctx }) => {
    const authority = ctx.cloudAgentAuthority;
    if (
      !authority ||
      ctx.userId !== authority.ownerId ||
      ctx.env.UTS_WORKSPACE_SIDEBAR_ACCEPT !== 'true'
    ) {
      throw new TRPCError({ code: 'FORBIDDEN', message: CLOUD_AGENT_PARENT_AUTHORITY_DENIED });
    }
    if (input.operation.type === 'move') {
      await assertCloudAgentChildTarget({
        env: ctx.env,
        authority,
        childSessionId: input.operation.childSessionId,
        expectedWorktreeId: input.operation.worktreeId,
      });
    }
    try {
      return await withDORetry(
        () => getWorkspaceStub(ctx.env, authority.ownerId, authority.parentSessionId),
        async stub => await stub.authorizeSidebar({ authority, ...input }),
        'authorizeSidebar'
      );
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.includes(CLOUD_AGENT_PARENT_AUTHORITY_DENIED) ||
          error.message.includes('Workspace authority denied'))
      ) {
        throw new TRPCError({ code: 'FORBIDDEN', message: CLOUD_AGENT_PARENT_AUTHORITY_DENIED });
      }
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Workspace authority is temporarily unavailable',
      });
    }
  });
