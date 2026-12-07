/**
 * Code Reviews - Zod Validation Schemas
 *
 * Runtime validation schemas for code review inputs.
 * Follows validation patterns used throughout the codebase.
 */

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

// ============================================================================
// Status and Ownership Schemas
// ============================================================================

/**
 * Code review status enum
 */
export const CodeReviewStatusSchema = z.enum(CODE_REVIEW_STATUSES);

/**
 * Code review terminal reason enum, for narrowing a persisted
 * `cloud_agent_code_reviews.terminal_reason` back to the shared union.
 */
export const CodeReviewTerminalReasonSchema = z.enum(CODE_REVIEW_TERMINAL_REASONS);

// ============================================================================
// GitHub Webhook Schemas
// ============================================================================

/**
 * GitHub user schema
 */
const GitHubUserSchema = z.object({
  login: z.string(),
});

/**
 * GitHub repository schema
 */
export const GitHubRepositorySchema = z.object({
  full_name: z.string(),
  private: z.boolean(),
});

/**
 * GitHub pull request base/head ref schema
 */
const GitHubRefSchema = z.object({
  ref: z.string(),
  sha: z.string(),
});

/**
 * GitHub pull request base schema (includes repo)
 */
const GitHubPullRequestBaseSchema = GitHubRefSchema.extend({
  repo: GitHubRepositorySchema,
});

/**
 * GitHub pull request schema
 */
export const GitHubPullRequestSchema = z.object({
  number: z.number().int().positive(),
  html_url: z.string().url(),
  title: z.string(),
  user: GitHubUserSchema,
  base: GitHubPullRequestBaseSchema,
  head: GitHubRefSchema,
});

/**
 * GitHub pull_request webhook payload
 * Actions: opened, synchronize, reopened
 */
export const CodeReviewWebhookPayloadSchema = z.object({
  action: z.enum(['opened', 'synchronize', 'reopened']),
  pull_request: GitHubPullRequestSchema,
  repository: GitHubRepositorySchema,
  sender: GitHubUserSchema,
});

// ============================================================================
// Database Operation Schemas
// ============================================================================

/**
 * Platform type for code reviews
 */
export const CodeReviewPlatformSchema = z.enum(CODE_REVIEW_PLATFORMS);
export type CodeReviewPlatform = z.infer<typeof CodeReviewPlatformSchema>;

/**
 * Create review params schema
 */
export const CreateReviewParamsSchema = z.object({
  owner: OwnerSchema,
  platformIntegrationId: z.string().uuid().optional(),
  repoFullName: z.string().min(1),
  prNumber: z.number().int().positive(),
  prUrl: z.string().url(),
  prTitle: z.string().min(1),
  prAuthor: z.string().min(1),
  prAuthorGithubId: z.string().optional(),
  baseRef: z.string().min(1),
  headRef: z.string().min(1),
  headSha: z.string().min(1),
  platform: CodeReviewPlatformSchema.default('github'),
  platformProjectId: z.number().int().positive().optional(),
  gitLabInstanceUrl: z.string().url().optional(),
  /**
   * Immutable provider repository identity captured from the trusted ingress
   * response: GitHub's numeric repository ID, GitLab's numeric target project
   * ID, or Bitbucket's repository UUID. Never derived from a mutable name.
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

/**
 * Update review status params schema
 */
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
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).default(0),
  status: CodeReviewStatusSchema.optional(),
  repoFullName: z.string().optional(),
  platform: CodeReviewPlatformSchema.optional(),
});

// ============================================================================
// tRPC Input Schemas
// ============================================================================

/**
 * List code reviews input (for organizations)
 */
export const ListCodeReviewsInputSchema = z.object({
  organizationId: z.string().uuid(),
  limit: z.number().int().min(1).max(100).default(50).optional(),
  offset: z.number().int().min(0).default(0).optional(),
  status: CodeReviewStatusSchema.optional(),
  repoFullName: z.string().optional(),
  platform: CodeReviewPlatformSchema.optional(),
});

/**
 * List code reviews input (for personal users)
 */
export const ListCodeReviewsForUserInputSchema = z.object({
  limit: z.number().int().min(1).max(100).default(50).optional(),
  offset: z.number().int().min(0).default(0).optional(),
  status: CodeReviewStatusSchema.optional(),
  repoFullName: z.string().optional(),
  platform: CodeReviewPlatformSchema.optional(),
});

/**
 * Get code review input
 */
export const GetCodeReviewInputSchema = z.object({
  reviewId: z.string().uuid(),
});

/**
 * Cancel code review input
 */
export const CancelCodeReviewInputSchema = z.object({
  reviewId: z.string().uuid(),
});

/**
 * Retrigger code review input
 */
export const RetriggerCodeReviewInputSchema = z.object({
  reviewId: z.string().uuid(),
});

// ============================================================================
// Trigger Schemas
// ============================================================================

/**
 * Trigger review params schema
 */
export const TriggerReviewParamsSchema = z.object({
  reviewId: z.string().uuid(),
  owner: OwnerSchema,
  agentConfig: z
    .object({
      config: CodeReviewAgentConfigSchema,
    })
    .passthrough(), // Allow additional fields beyond config
});

// ============================================================================
// Inferred TypeScript Types from Zod Schemas
// ============================================================================

/**
 * Infer TypeScript types from Zod schemas for use in function signatures.
 * These provide type safety while keeping schemas as the single source of truth.
 */
export type CodeReviewStatus = z.infer<typeof CodeReviewStatusSchema>;
export { OwnerSchema, type Owner };
export type CreateReviewParams = z.infer<typeof CreateReviewParamsSchema>;
export type UpdateReviewStatusParams = z.infer<typeof UpdateReviewStatusParamsSchema>;
export type ListReviewsParams = z.infer<typeof ListReviewsParamsSchema>;
export type TriggerReviewParams = z.infer<typeof TriggerReviewParamsSchema>;
