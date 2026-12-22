import { z } from 'zod';
import { cloudAgentWorktreeIdSchema } from './cloud-agent-worktree-scope';

export const hostedWorkspacePullRequestRefreshStatusSchema = z.enum([
  'refreshed',
  'no_pr',
  'no_integration',
  'rate_limited',
  'throttled',
  'unavailable',
  'failed',
]);

export type HostedWorkspacePullRequestRefreshStatus = z.infer<
  typeof hostedWorkspacePullRequestRefreshStatusSchema
>;

export const hostedWorkspacePullRequestRefreshRequestSchema = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    userId: z.string().min(1),
    organizationId: z.uuid().nullable(),
  })
  .strict();

export type HostedWorkspacePullRequestRefreshRequest = z.infer<
  typeof hostedWorkspacePullRequestRefreshRequestSchema
>;

export const hostedWorkspacePullRequestRefreshResultSchema = z
  .object({
    status: hostedWorkspacePullRequestRefreshStatusSchema,
    retryAt: z.string().min(1).nullable(),
  })
  .strict();

export type HostedWorkspacePullRequestRefreshResult = z.infer<
  typeof hostedWorkspacePullRequestRefreshResultSchema
>;
