import { egressRequestSupported } from '@kilocode/worker-utils/sandbox-provider-capabilities';
import { TRPCError } from '@trpc/server';
import { egressAuditStore } from '../../egress/sandbox-egress.js';
import { withLogTags } from '../../logger.js';
import type {} from '../../persistence/session-metadata.js';
import { readSessionMetadata } from '../../sandbox-session/session-rpc.js';
import { getSandboxSessionStub } from '../../sandbox-session/session-stub.js';
import { requireCurrentSessionAccess } from '../../session-access.js';
import { expectedSessionOrganizationId } from '../../hosted-tenant.js';
import { sameOrganizationId } from '../../shared/organization-id.js';
import { cloudAgentManagedProcedure } from '../auth.js';
import { GetEgressAuditInput, GetEgressAuditOutput } from '../schemas.js';

export function createSessionEgressAuditHandlers() {
  return {
    getEgressAudit: cloudAgentManagedProcedure
      .input(GetEgressAuditInput)
      .output(GetEgressAuditOutput)
      .query(({ input, ctx }) =>
        withLogTags({ source: 'getEgressAudit' }, async () => {
          const tenant = expectedSessionOrganizationId(ctx);
          if (
            tenant !== undefined &&
            input.organizationId !== undefined &&
            !sameOrganizationId(tenant, input.organizationId)
          ) {
            throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
          }
          const access = await requireCurrentSessionAccess({
            env: ctx.env,
            kiloUserId: ctx.userId,
            cloudAgentSessionId: input.cloudAgentSessionId,
            expectedOrganizationId: tenant === undefined ? input.organizationId : tenant,
          });

          const metadata = await readSessionMetadata(
            getSandboxSessionStub(ctx.env, ctx.userId, input.cloudAgentSessionId)
          );
          if (!metadata) {
            throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
          }
          if (
            metadata.identity.userId !== ctx.userId ||
            metadata.identity.sessionId !== input.cloudAgentSessionId ||
            !sameOrganizationId(metadata.identity.orgId, access.organizationId)
          ) {
            throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
          }

          const workspace = metadata.workspace;
          if (workspace?.egressAudit !== true) return { records: [], nextCursor: null };

          const sandboxId = workspace.sandboxId;
          if (!sandboxId) {
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: 'Session has no sandbox audit history',
            });
          }
          if (
            workspace.sandboxProvider === undefined ||
            !egressRequestSupported(workspace.sandboxProvider, workspace) ||
            workspace.sandboxRoute !== undefined ||
            (workspace.sandboxKind !== undefined
              ? workspace.sandboxKind !== 'isolated'
              : !sandboxId.startsWith('ses-'))
          ) {
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: 'Egress audit is not available for this sandbox',
            });
          }

          return egressAuditStore(ctx.env, { logicalSandboxId: sandboxId }).getEgressAudit({
            cursor: input.cursor,
            limit: input.limit,
          });
        })
      ),
  };
}
