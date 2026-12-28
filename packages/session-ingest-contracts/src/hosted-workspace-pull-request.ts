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

export const hostedWorkspacePullRequestRefreshFailureReasonSchema = z.enum([
  'no_integration',
  'malformed_installation',
  'rate_limited',
  'throttled',
  'unavailable',
  'fetch_failed',
]);

export type HostedWorkspacePullRequestRefreshFailureReason = z.infer<
  typeof hostedWorkspacePullRequestRefreshFailureReasonSchema
>;

export const hostedWorkspacePullRequestRefreshFailureReason =
  hostedWorkspacePullRequestRefreshFailureReasonSchema.enum;

export const hostedWorkspacePullRequestRefreshFailureCauseSchema = z.object({
  reason: hostedWorkspacePullRequestRefreshFailureReasonSchema,
  retryAt: z.string().min(1).optional(),
});

export const hostedWorkspacePullRequestRefreshFailureCause = (
  reason: HostedWorkspacePullRequestRefreshFailureReason,
  retryAt?: string
) => (retryAt === undefined ? { reason } : { reason, retryAt });

export const hostedWorkspacePullRequestRefreshFailureStatusByReason: Record<
  HostedWorkspacePullRequestRefreshFailureReason,
  HostedWorkspacePullRequestRefreshStatus
> = {
  no_integration: 'no_integration',
  malformed_installation: 'failed',
  rate_limited: 'rate_limited',
  throttled: 'throttled',
  unavailable: 'unavailable',
  fetch_failed: 'failed',
};
