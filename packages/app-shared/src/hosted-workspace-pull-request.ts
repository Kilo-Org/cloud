import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';
import * as z from 'zod';

/**
 * Outcome of an explicit hosted workspace pull-request refresh, shared by the
 * internal web refresh route and the cloud-agent-next worker.
 */
export const HOSTED_WORKSPACE_PULL_REQUEST_REFRESH_STATUSES = [
  'refreshed',
  'no_pr',
  'no_integration',
  'rate_limited',
  'throttled',
  'unavailable',
  'failed',
] as const;

export const hostedWorkspacePullRequestRefreshStatusSchema = z.enum(
  HOSTED_WORKSPACE_PULL_REQUEST_REFRESH_STATUSES
);

export type HostedWorkspacePullRequestRefreshStatus = z.infer<
  typeof hostedWorkspacePullRequestRefreshStatusSchema
>;

/** Request body for the internal hosted workspace PR refresh route. */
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

/**
 * Strict internal wire response. `retryAt` must be non-empty when present;
 * an empty string is rejected so the worker falls back to `failed`.
 */
export const hostedWorkspacePullRequestRefreshResultSchema = z
  .object({
    status: hostedWorkspacePullRequestRefreshStatusSchema,
    retryAt: z.string().min(1).nullable(),
  })
  .strict();

export type HostedWorkspacePullRequestRefreshResult = z.infer<
  typeof hostedWorkspacePullRequestRefreshResultSchema
>;

/** Public refresh projection used by tRPC output; allows any string or null. */
export const hostedWorkspacePullRequestRefreshSchema = z
  .object({
    status: hostedWorkspacePullRequestRefreshStatusSchema,
    retryAt: z.string().nullable(),
  })
  .strict();

export type HostedWorkspacePullRequestRefresh = z.infer<
  typeof hostedWorkspacePullRequestRefreshSchema
>;
