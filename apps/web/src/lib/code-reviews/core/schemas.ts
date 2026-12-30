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

// Accepts the PostgreSQL timestamptz text shape the list endpoint returns
// (e.g. `2026-03-04 05:06:07.123456+00`) as well as ISO-8601 timestamps from
// clients, while rejecting values Postgres cannot parse before the cursor
// reaches the query.
const TIMESTAMPTZ_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(?:Z|([+-])(\d{2})(?::?(\d{2}))?)?)?$/;

function isValidTimestamptz(value: string): boolean {
  const match = TIMESTAMPTZ_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] === undefined ? 0 : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const tzHour = match[9] === undefined ? 0 : Number(match[9]);
  const tzMinute = match[10] === undefined ? 0 : Number(match[10]);
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzHour > 15 ||
    tzMinute > 59
  ) {
    return false;
  }
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day >= 1 && day <= daysInMonth;
}

/**
 * List reviews params schema
 */
export const CodeReviewListCursorSchema = z.object({
  createdAt: z.string().refine(isValidTimestamptz, { message: 'Invalid cursor timestamp' }),
  id: z.string().uuid(),
});
export type CodeReviewListCursor = z.infer<typeof CodeReviewListCursorSchema>;

export const ListReviewsParamsSchema = z.object({
  owner: OwnerSchema,
  limit: z.number().int().min(1).max(MAX_LIST_LIMIT).default(DEFAULT_LIST_LIMIT),
  offset: z.number().int().min(0).default(DEFAULT_LIST_OFFSET),
  cursor: CodeReviewListCursorSchema.optional(),
  includeTotal: z.boolean().optional(),
  status: CodeReviewStatusSchema.optional(),
  repoFullName: z.string().optional(),
  platform: CodeReviewPlatformSchema.optional(),
});

export const ListCodeReviewsInputSchema = z.object({
  organizationId: z.string().uuid(),
  limit: z.number().int().min(1).max(MAX_LIST_LIMIT).default(DEFAULT_LIST_LIMIT).optional(),
  offset: z.number().int().min(0).default(DEFAULT_LIST_OFFSET).optional(),
  cursor: CodeReviewListCursorSchema.optional(),
  includeTotal: z.boolean().optional(),
  status: CodeReviewStatusSchema.optional(),
  repoFullName: z.string().optional(),
  platform: CodeReviewPlatformSchema.optional(),
});

export const ListCodeReviewsForUserInputSchema = z.object({
  limit: z.number().int().min(1).max(MAX_LIST_LIMIT).default(DEFAULT_LIST_LIMIT).optional(),
  offset: z.number().int().min(0).default(DEFAULT_LIST_OFFSET).optional(),
  cursor: CodeReviewListCursorSchema.optional(),
  includeTotal: z.boolean().optional(),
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
