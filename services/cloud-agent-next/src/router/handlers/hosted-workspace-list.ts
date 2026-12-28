import {
  cloudAgentWorktreeIdSchema,
  type CloudAgentWorkspaceSummary,
  validateCloudAgentRootSessionsCursor,
  validateCloudAgentWorkspacesCursor,
} from '@kilocode/session-ingest-contracts';
import { hasOrganizationAccess } from '@kilocode/worker-utils';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { getPgDb } from '../../db/pg.js';
import { protectedProcedure } from '../auth.js';
import { hostedSessionSummarySchema } from './hosted-session-list.js';
import { getCloudAgentWorkspace } from './hosted-workspace-access.js';
import {
  readWorkspacePullRequestSummaries,
  workspacePullRequestKey,
  workspacePullRequestSummarySchema,
  type WorkspacePullRequestSummary,
} from '../../session/workspace-pull-request.js';
import { effectiveHostedTenant } from '../../hosted-tenant.js';
import { sessionIngest } from '../../session-ingest-auth.js';
import {
  filterInteractiveSessionSso,
  requireInteractiveSessionSso,
} from '../../interactive-session-sso.js';

const hostedWorkspaceSessionSummarySchema = hostedSessionSummarySchema.extend({
  workspaceId: cloudAgentWorktreeIdSchema,
});

export const hostedWorkspaceSummarySchema = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    userId: z.string().min(1),
    organizationId: z.string().nullable(),
    name: z.string().nullable(),
    repositoryProvider: z.enum(['github', 'gitlab', 'bitbucket', 'git']).nullable(),
    gitUrl: z.string().max(2048).nullable(),
    gitBranch: z.string().max(512).nullable(),
    profileId: z.string().nullable(),
    pullRequest: workspacePullRequestSummarySchema.nullable(),
    deletionState: z.enum(['active', 'deleting', 'deleted']),
    created: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
    lastActivity: z.number().int().nonnegative(),
    sessions: z.array(hostedWorkspaceSessionSummarySchema),
    nextSessionCursor: z
      .string()
      .min(1)
      .max(256)
      .refine(validateCloudAgentRootSessionsCursor)
      .nullable(),
  })
  .strict();

export const listHostedWorkspacesInput = z
  .object({
    limit: z.number().int().min(1).max(50).default(50),
    sessionLimit: z.number().int().min(1).max(100).default(10),
    cursor: z
      .string()
      .min(1)
      .max(256)
      .refine(validateCloudAgentWorkspacesCursor, 'Invalid hosted workspaces cursor')
      .optional(),
    repositoryUrl: z.string().min(1).max(2048).optional(),
  })
  .strict();

export const listHostedWorkspacesOutput = z
  .object({
    items: z.array(hostedWorkspaceSummarySchema),
    nextCursor: z.string().min(1).max(256).refine(validateCloudAgentWorkspacesCursor).nullable(),
  })
  .strict();

export const getHostedWorkspaceInput = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    sessionLimit: z.number().int().min(1).max(100).default(100),
    sessionCursor: z
      .string()
      .min(1)
      .max(256)
      .refine(validateCloudAgentRootSessionsCursor, 'Invalid hosted sessions cursor')
      .optional(),
  })
  .strict();

export const getHostedWorkspaceOutput = hostedWorkspaceSummarySchema.nullable();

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
