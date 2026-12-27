import { FULL_COMMIT_SHA_CASE_INSENSITIVE_PATTERN } from '@kilocode/session-ingest-contracts';
import * as z from 'zod';
import {
  CODE_REVIEW_PLATFORMS,
  ManualCodeReviewConfigSchema,
  CodeReviewTypeSchema,
  CodeReviewTriggerSourceSchema,
  CODE_REVIEW_TERMINAL_REASONS,
} from '@kilocode/db/schema-types';
import { CODE_REVIEW_STATUSES } from '@kilocode/app-shared/code-review';
import { CodeReviewAgentConfigSchema } from '@/lib/agent-config/core/types';
import { OwnerSchema, type Owner } from '@/lib/agent-config/core/owner';
import { toSafeHttpUrl } from '@/lib/safe-http-url';
import { DEFAULT_LIST_LIMIT, DEFAULT_LIST_OFFSET, MAX_LIST_LIMIT } from './constants';

export const HttpUrlSchema = z
  .string()
  .refine(value => toSafeHttpUrl(value) !== undefined, { message: 'Invalid HTTP(S) URL' });

export const CommitShaSchema = z
  .string()
  .regex(FULL_COMMIT_SHA_CASE_INSENSITIVE_PATTERN, { message: 'Invalid commit SHA' });

export const CodeReviewStatusSchema = z.enum(CODE_REVIEW_STATUSES);

/**
 * Code review terminal reason enum, for narrowing a persisted
 * `cloud_agent_code_reviews.terminal_reason` back to the shared union.
 */
export const CodeReviewTerminalReasonSchema = z.enum(CODE_REVIEW_TERMINAL_REASONS);

const GitHubUserSchema = z.object({
  login: z.string(),
});

export const GitHubRepositorySchema = z.object({
  full_name: z.string(),
  private: z.boolean(),
});

const GitHubRefSchema = z.object({
  ref: z.string(),
  sha: z.string(),
});

const GitHubPullRequestBaseSchema = GitHubRefSchema.extend({
  repo: GitHubRepositorySchema,
});

export const GitHubPullRequestSchema = z.object({
  number: z.number().int().positive(),
  html_url: HttpUrlSchema,
  title: z.string(),
  user: GitHubUserSchema,
  base: GitHubPullRequestBaseSchema,
  head: GitHubRefSchema,
});

export const CodeReviewWebhookPayloadSchema = z.object({
  action: z.enum(['opened', 'synchronize', 'reopened']),
  pull_request: GitHubPullRequestSchema,
  repository: GitHubRepositorySchema,
  sender: GitHubUserSchema,
});

export const CodeReviewPlatformSchema = z.enum(CODE_REVIEW_PLATFORMS);
export type CodeReviewPlatform = z.infer<typeof CodeReviewPlatformSchema>;

export const CreateReviewParamsSchema = z.object({
  owner: OwnerSchema,
  platformIntegrationId: z.string().uuid().optional(),
  repoFullName: z.string().min(1),
  prNumber: z.number().int().positive(),
  prUrl: HttpUrlSchema,
  prTitle: z.string().min(1),
  prAuthor: z.string().min(1),
  prAuthorGithubId: z.string().optional(),
  baseRef: z.string().min(1),
  headRef: z.string().min(1),
  headSha: CommitShaSchema,
  platform: CodeReviewPlatformSchema.default('github'),
  platformProjectId: z.number().int().positive().optional(),
  gitLabInstanceUrl: HttpUrlSchema.optional(),
  /**
   * Immutable provider repository identity captured from the trusted ingress
   * response: GitHub's numeric repository ID, GitLab's instance-qualified
   * `<instanceUrl>/-/projects/<projectId>` identity, or Bitbucket's repository
   * UUID. Never derived from a mutable name.
   */
  providerRepositoryId: z.string().min(1).optional(),
  manualConfig: ManualCodeReviewConfigSchema.nullable().optional(),
  /**
   * Client-generated key for one manual start intent, stable across a retry of
   * the same draft. The unique index on it makes a repeat insert resolve to the
   * review the first attempt produced instead of creating a second one. Unset
   * for webhook-created and keyless manual reviews.
   */
  manualOperationKey: z.string().min(1).max(128).optional(),
  // Review type for this run; unset defaults to standard at the insert boundary.
  reviewType: CodeReviewTypeSchema.optional(),
  // Origin of the run (manual vs webhook); optional for legacy/unknown callers.
  triggerSource: CodeReviewTriggerSourceSchema.optional(),
});

export const UpdateReviewStatusParamsSchema = z.object({
  reviewId: z.string().uuid(),
  status: CodeReviewStatusSchema,
  sessionId: z.string().optional(),
  errorMessage: z.string().optional(),
  startedAt: z.date().optional(),
  completedAt: z.date().optional(),
});

/**
 * List reviews params schema
 */
export const ListReviewsParamsSchema = z.object({
  owner: OwnerSchema,
  limit: z.number().int().min(1).max(MAX_LIST_LIMIT).default(DEFAULT_LIST_LIMIT),
  offset: z.number().int().min(0).default(DEFAULT_LIST_OFFSET),
  status: CodeReviewStatusSchema.optional(),
  repoFullName: z.string().optional(),
  platform: CodeReviewPlatformSchema.optional(),
});

export const ListCodeReviewsInputSchema = z.object({
  organizationId: z.string().uuid(),
  limit: z.number().int().min(1).max(MAX_LIST_LIMIT).default(DEFAULT_LIST_LIMIT).optional(),
  offset: z.number().int().min(0).default(DEFAULT_LIST_OFFSET).optional(),
  status: CodeReviewStatusSchema.optional(),
  repoFullName: z.string().optional(),
  platform: CodeReviewPlatformSchema.optional(),
});

export const ListCodeReviewsForUserInputSchema = z.object({
  limit: z.number().int().min(1).max(MAX_LIST_LIMIT).default(DEFAULT_LIST_LIMIT).optional(),
  offset: z.number().int().min(0).default(DEFAULT_LIST_OFFSET).optional(),
  status: CodeReviewStatusSchema.optional(),
  repoFullName: z.string().optional(),
  platform: CodeReviewPlatformSchema.optional(),
});

export const GetCodeReviewInputSchema = z.object({
  reviewId: z.string().uuid(),
});

export const CancelCodeReviewInputSchema = z.object({
  reviewId: z.string().uuid(),
});

export const RetriggerCodeReviewInputSchema = z.object({
  reviewId: z.string().uuid(),
});

export const TriggerReviewParamsSchema = z.object({
  reviewId: z.string().uuid(),
  owner: OwnerSchema,
  agentConfig: z
    .object({
      config: CodeReviewAgentConfigSchema,
    })
    .passthrough(),
});

export type CodeReviewStatus = z.infer<typeof CodeReviewStatusSchema>;
export { OwnerSchema, type Owner };
export type CreateReviewParams = z.infer<typeof CreateReviewParamsSchema>;
export type UpdateReviewStatusParams = z.infer<typeof UpdateReviewStatusParamsSchema>;
export type ListReviewsParams = z.infer<typeof ListReviewsParamsSchema>;
export type TriggerReviewParams = z.infer<typeof TriggerReviewParamsSchema>;
