import { SidebarOperationSchema } from '@kilocode/worker-utils/workspace-sidebar-grant';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { CLOUD_AGENT_PARENT_AUTHORITY_DENIED } from '../../cloud-agent-authority.js';
import { assertCloudAgentChildTarget } from '../../cloud-agent-child-management.js';
import { getWorkspaceStub } from '../../control-plane/workspace/workspace-stub.js';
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
    if (!authority || ctx.userId !== authority.ownerId) {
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
      return await getWorkspaceStub(
        ctx.env,
        authority.ownerId,
        authority.parentSessionId
      ).authorizeSidebar({ authority, ...input });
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

/**
 * The visibility read behind the scoped MCP folder tools. It answers whether a
 * sidebar operation would be allowed now; it is a mutation only because the
 * worker admits a Cloud Agent authority token on POST, no-query procedures.
 * Folder calls still use `authorizeWorkspaceSidebar` and its proof.
 */
export const workspaceSidebarStatus = t.procedure
  .input(z.strictObject({}))
  .mutation(async ({ ctx }) => {
    const authority = ctx.cloudAgentAuthority;
    if (!authority || ctx.userId !== authority.ownerId) {
      throw new TRPCError({ code: 'FORBIDDEN', message: CLOUD_AGENT_PARENT_AUTHORITY_DENIED });
    }
    try {
      return await getWorkspaceStub(
        ctx.env,
        authority.ownerId,
        authority.parentSessionId
      ).sidebarGrantStatus(authority);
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
