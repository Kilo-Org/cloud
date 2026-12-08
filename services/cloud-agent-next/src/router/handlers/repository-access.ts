import type { SessionMetadata } from '../../persistence/session-metadata.js';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import {
  repositoryAccessChangeSchema,
  repositoryAccessViewSchema,
} from '@kilocode/worker-utils/workspace-repository-access';
import { repositoryAccessProcedure } from '../auth.js';
import { requireCurrentSessionAccess } from '../../session-access.js';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub.js';
import type { TRPCContext } from '../../types.js';

async function loadSessionMetadata(
  ctx: TRPCContext,
  userId: string,
  sessionId: string
): Promise<SessionMetadata | null> {
  return getSandboxSessionStub(ctx.env, userId, sessionId).getMetadata();
}

async function sandboxForRepositoryAccess(ctx: TRPCContext, sessionId: string) {
  const access = await requireCurrentSessionAccess({
    env: ctx.env,
    kiloUserId: ctx.userId,
    cloudAgentSessionId: sessionId,
  });
  const metadata = await loadSessionMetadata(ctx, ctx.userId, sessionId);
  if (
    !metadata ||
    metadata.identity.userId !== ctx.userId ||
    metadata.identity.sessionId !== sessionId ||
    (metadata.identity.orgId ?? null) !== access.organizationId
  )
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
  const sandboxId = metadata.workspace?.sandboxId;
  if (!sandboxId)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Repository authorization unavailable',
    });
  return ctx.env.SANDBOX_CONTROL.getByName(sandboxId);
}
function repositoryAccessError(error: unknown): TRPCError {
  const reason =
    [
      'repository_access_new_workspaces_only',
      'repository_limit_reached',
      'repository_access_required',
      'repository_read_only',
      'operation_not_supported',
      'authorization_unavailable',
    ].find(reason => error instanceof Error && error.message.includes(reason)) ??
    'authorization_unavailable';
  return new TRPCError({ code: 'PRECONDITION_FAILED', message: reason });
}

export function createRepositoryAccessHandlers() {
  return {
    getRepositoryAccess: repositoryAccessProcedure
      .input(z.object({ sessionId: z.string().min(1) }).strict())
      .output(repositoryAccessViewSchema)
      .query(async ({ input, ctx }) => {
        const sandbox = await sandboxForRepositoryAccess(ctx, input.sessionId);
        try {
          return await sandbox.getRepositoryAccess({
            ownerId: ctx.userId,
            sessionId: input.sessionId,
          });
        } catch (error) {
          throw repositoryAccessError(error);
        }
      }),
    changeRepositoryAccess: repositoryAccessProcedure
      .input(repositoryAccessChangeSchema)
      .output(z.object({ changed: z.boolean(), current: repositoryAccessViewSchema }))
      .mutation(async ({ input, ctx }) => {
        const sandbox = await sandboxForRepositoryAccess(ctx, input.sessionId);
        try {
          return await sandbox.changeRepositoryAccess({ ...input, ownerId: ctx.userId });
        } catch (error) {
          throw repositoryAccessError(error);
        }
      }),
  };
}
