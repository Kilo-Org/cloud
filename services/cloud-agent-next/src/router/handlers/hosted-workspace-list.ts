import {
  cloudAgentWorktreeIdSchema,
  type CloudAgentWorkspaceSummary,
} from '@kilocode/session-ingest-contracts';
import { hasOrganizationAccess } from '@kilocode/worker-utils';
import { TRPCError } from '@trpc/server';
import { getPgDb } from '../../db/pg.js';
import { protectedProcedure } from '../auth.js';
import { getCloudAgentWorkspace } from './hosted-workspace-access.js';
import {
  readWorkspacePullRequestSummaries,
  workspacePullRequestKey,
  type WorkspacePullRequestSummary,
} from '../../session/workspace-pull-request.js';
import { effectiveHostedTenant } from '../../hosted-tenant.js';
import { sessionIngest } from '../../session-ingest-auth.js';
import {
  filterInteractiveSessionSso,
  requireInteractiveSessionSso,
} from '../../interactive-session-sso.js';
import {
  getHostedWorkspaceInputSchema as getHostedWorkspaceInput,
  getHostedWorkspaceOutputSchema as getHostedWorkspaceOutput,
  hostedWorkspaceSummarySchema,
  listHostedWorkspacesInputSchema as listHostedWorkspacesInput,
  listHostedWorkspacesOutputSchema as listHostedWorkspacesOutput,
} from '../../shared/hosted-workspace-contracts.js';

export {
  getHostedWorkspaceInput,
  getHostedWorkspaceOutput,
  hostedWorkspaceSummarySchema,
  listHostedWorkspacesInput,
  listHostedWorkspacesOutput,
};

export const listHostedWorkspaces = protectedProcedure
  .input(listHostedWorkspacesInput)
  .output(listHostedWorkspacesOutput)
  .query(async ({ input, ctx }) => {
    const params = { kiloUserId: ctx.userId, ...input };
    const tenant = effectiveHostedTenant(ctx);
    if (tenant !== undefined && tenant.organizationId !== null) {
      if (
        !(await hasOrganizationAccess(getPgDb(ctx.env), {
          kiloUserId: ctx.userId,
          organizationId: tenant.organizationId,
        }))
      ) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Organization access denied',
        });
      }
      await requireInteractiveSessionSso(ctx.env, tenant.organizationId);
    }
    const ingest = sessionIngest(ctx.env, ctx.executionCtx);
    const page = tenant
      ? await ingest.listTenantCloudAgentWorkspaces(tenant.organizationId, params)
      : await ingest.listCloudAgentWorkspaces(params);
    const items = await filterInteractiveSessionSso(
      ctx.env,
      page.items,
      workspace => workspace.organizationId
    );
    const pullRequests = await readWorkspacePullRequestSummaries(ctx.env, {
      userId: ctx.userId,
      workspaces: items,
    });
    return {
      items: items.map(workspace =>
        projectWorkspace(
          workspace,
          ctx.userId,
          pullRequests.get(workspacePullRequestKey(workspace)) ?? null
        )
      ),
      nextCursor: page.nextCursor,
    };
  });

export const getHostedWorkspace = protectedProcedure
  .input(getHostedWorkspaceInput)
  .output(getHostedWorkspaceOutput)
  .query(async ({ input, ctx }) => {
    // Another tenant's workspace is as absent to a hosted CLI token as a missing one.
    const workspace = await getCloudAgentWorkspace(ctx, { kiloUserId: ctx.userId, ...input });
    if (!workspace) return null;
    if (workspace.organizationId !== null) {
      if (
        !(await hasOrganizationAccess(getPgDb(ctx.env), {
          kiloUserId: ctx.userId,
          organizationId: workspace.organizationId,
        }))
      ) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Workspace access denied' });
      }
      await requireInteractiveSessionSso(ctx.env, workspace.organizationId);
    }
    const pullRequests = await readWorkspacePullRequestSummaries(ctx.env, {
      userId: ctx.userId,
      workspaces: [workspace],
    });
    return projectWorkspace(
      workspace,
      ctx.userId,
      pullRequests.get(workspacePullRequestKey(workspace)) ?? null
    );
  });

function projectWorkspace(
  workspace: CloudAgentWorkspaceSummary,
  userId: string,
  pullRequest: WorkspacePullRequestSummary | null
) {
  return {
    ...workspace,
    userId,
    pullRequest,
    sessions: workspace.sessions.map(session => ({
      ...session,
      workspaceId: cloudAgentWorktreeIdSchema.parse(session.workspaceId),
      userId,
    })),
  };
}
