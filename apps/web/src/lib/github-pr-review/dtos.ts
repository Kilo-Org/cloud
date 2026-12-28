import 'server-only';

import { FILES_MAX_PAGES, FILES_PAGE_SIZE, ReviewSideSchema } from '@kilocode/app-shared/pr-review';
import { z } from 'zod';

export const GitHubPrReviewAuthorSchema = z
  .object({
    login: z.string().min(1),
    avatarUrl: z.string().url().nullable(),
  })
  .strict();

export const GITHUB_PR_REVIEW_REVIEWER_STATES = [
  'APPROVED',
  'CHANGES_REQUESTED',
  'COMMENTED',
  'DISMISSED',
  'PENDING',
] as const;

export const GitHubPrReviewReviewerStateSchema = z.enum(GITHUB_PR_REVIEW_REVIEWER_STATES);

/** A reviewer's latest state on the PR, or PENDING when only a request exists. */
export const GitHubPrReviewReviewerSchema = GitHubPrReviewAuthorSchema.extend({
  state: GitHubPrReviewReviewerStateSchema,
});

export const GITHUB_PR_REVIEW_OVERVIEW_STATES = ['open', 'closed', 'merged'] as const;

export const GitHubPrReviewOverviewStateSchema = z.enum(GITHUB_PR_REVIEW_OVERVIEW_STATES);

export const GITHUB_PR_REVIEW_REVIEW_DECISIONS = [
  'REVIEW_REQUIRED',
  'APPROVED',
  'CHANGES_REQUESTED',
] as const;

export const GitHubPrReviewReviewDecisionSchema = z.enum(GITHUB_PR_REVIEW_REVIEW_DECISIONS);

/** A repository label. `color` is GitHub's 6-digit hex WITHOUT the leading `#`. */
export const GitHubPrReviewLabelSchema = z
  .object({
    name: z.string().min(1),
    color: z.string(),
  })
  .strict();

/** An issue this PR closes when it merges — GitHub's "Development" sidebar box. */
export const GitHubPrReviewLinkedIssueSchema = z
  .object({
    number: z.number().int().positive(),
    title: z.string(),
    url: z.string().url(),
    closed: z.boolean(),
  })
  .strict();

export const GitHubPrReviewOverviewSchema = z
  .object({
    number: z.number().int().positive(),
    title: z.string(),
    bodyMarkdown: z.string().nullable(),
    author: GitHubPrReviewAuthorSchema.nullable(),
    state: GitHubPrReviewOverviewStateSchema,
    draft: z.boolean(),
    baseRef: z.string(),
    headRef: z.string(),
    isCrossRepo: z.boolean(),
    headRepoFullName: z.string().nullable(),
    headSha: z.string().min(1),
    prNodeId: z.string().min(1),
    counts: z
      .object({
        commits: z.number().int().nonnegative(),
        changedFiles: z.number().int().nonnegative(),
        additions: z.number().int().nonnegative(),
        deletions: z.number().int().nonnegative(),
      })
      .strict(),
    mergeable: z.boolean().nullable(),
    mergeableState: z.string().nullable(),
    autoMerge: z
      .object({
        method: z.string(),
      })
      .nullable(),
    reviewDecision: GitHubPrReviewReviewDecisionSchema.nullable(),

    labels: z.array(GitHubPrReviewLabelSchema),
    assignees: z.array(GitHubPrReviewAuthorSchema),
    // Empty when the GraphQL enrichment leg degraded — the overview still
    // renders, it just omits the reviewer and linked-issue rows.
    reviewers: z.array(GitHubPrReviewReviewerSchema),
    linkedIssues: z.array(GitHubPrReviewLinkedIssueSchema),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    closedAt: z.string().nullable(),
    mergedAt: z.string().nullable(),
    mergedBy: GitHubPrReviewAuthorSchema.nullable(),
    /** Conversation comments plus review comments — the Discussion tab badge. */
    commentCount: z.number().int().nonnegative(),
    repo: z
      .object({
        allowMergeCommit: z.boolean(),
        allowSquashMerge: z.boolean(),
        allowRebaseMerge: z.boolean(),
        allowAutoMerge: z.boolean(),
        deleteBranchOnMerge: z.boolean(),
        allowUpdateBranch: z.boolean(),
        viewerCanPush: z.boolean(),
        viewerCanAdmin: z.boolean(),
        viewerLogin: z.string().nullable(),
      })
      .strict(),
  })
  .strict();
export type GitHubPrReviewOverview = z.infer<typeof GitHubPrReviewOverviewSchema>;

export const GitHubPrReviewCheckRunSchema = z
  .object({
    name: z.string().min(1),
    status: z.string(),
    conclusion: z.string().nullable(),
    detailsUrl: z.string().url().nullable(),
    appName: z.string().nullable(),
  })
  .strict();

export const GitHubPrReviewChecksResultSchema = z
  .object({
    checkRuns: z.array(GitHubPrReviewCheckRunSchema),
    rollup: z
      .object({
        total: z.number().int().nonnegative(),
        success: z.number().int().nonnegative(),
        failure: z.number().int().nonnegative(),
        pending: z.number().int().nonnegative(),
        skipped: z.number().int().nonnegative(),
      })
      .strict(),
    // Present only when the result is partial; omitted for complete listings
    // so refs under the ceiling keep the existing result shape.
    truncated: z.boolean().optional(),
  })
  .strict();
export type GitHubPrReviewChecksResult = z.infer<typeof GitHubPrReviewChecksResultSchema>;

export const GitHubPrReviewFileSchema = z
  .object({
    path: z.string().min(1),
    previousPath: z.string().nullable(),
    status: z.string(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    patch: z.string().nullable(),
    patchMissing: z.boolean(),
  })
  .strict();
export type GitHubPrReviewFile = z.infer<typeof GitHubPrReviewFileSchema>;

export const GitHubPrReviewFilesResultSchema = z
  .object({
    files: z.array(GitHubPrReviewFileSchema),
    nextCursor: z.number().int().nullable(),
  })
  .strict();
export type GitHubPrReviewFilesResult = z.infer<typeof GitHubPrReviewFilesResultSchema>;

export const GitHubPrReviewFileLinesResultSchema = z
  .object({
    lines: z.array(z.string()),
    totalLines: z.number().int().nonnegative(),
  })
  .strict();
export type GitHubPrReviewFileLinesResult = z.infer<typeof GitHubPrReviewFileLinesResultSchema>;

export const GitHubPrReviewReactionSchema = z
  .object({
    content: z.string(),
    count: z.number().int().nonnegative(),
    viewerHasReacted: z.boolean(),
  })
  .strict();

export const GitHubPrReviewReviewCommentSchema = z
  .object({
    commentId: z.number().int().positive(),
    nodeId: z.string().min(1),
    author: GitHubPrReviewAuthorSchema.nullable(),
    bodyMarkdown: z.string(),
    createdAt: z.string(),
    reactions: z.array(GitHubPrReviewReactionSchema),
  })
  .strict();
export type GitHubPrReviewReviewComment = z.infer<typeof GitHubPrReviewReviewCommentSchema>;

export const GitHubPrReviewReviewThreadSchema = z
  .object({
    threadId: z.string().min(1),
    isResolved: z.boolean(),
    isOutdated: z.boolean(),
    subjectType: z.enum(['LINE', 'FILE']),
    path: z.string().nullable(),
    line: z.number().int().nullable(),
    startLine: z.number().int().nullable(),
    originalLine: z.number().int().nullable(),
    originalStartLine: z.number().int().nullable(),
    diffSide: ReviewSideSchema.nullable(),
    diffHunk: z.string().nullable(),
    comments: z.array(GitHubPrReviewReviewCommentSchema),
  })
  .strict();
export type GitHubPrReviewReviewThread = z.infer<typeof GitHubPrReviewReviewThreadSchema>;

export const GitHubPrReviewReviewThreadsResultSchema = z
  .object({
    threads: z.array(GitHubPrReviewReviewThreadSchema),
    conversation: z.array(GitHubPrReviewReviewCommentSchema),
    nextCursor: z.string().nullable(),
    // Present only when the issue-comment conversation was cut at its page or
    // byte ceiling; omitted for complete listings so PRs under the ceiling
    // keep the existing result shape. Mobile reads this as conversation
    // truncation.
    truncated: z.boolean().optional(),
    // Present only when any review thread stopped reading its comments at the
    // per-thread page ceiling or the response byte ceiling. Kept separate from
    // `truncated` so a cut thread is never reported as a cut conversation.
    threadCommentsTruncated: z.boolean().optional(),
    // Present only when review thread metadata (a path, diffHunk, or whole
    // thread) was clamped or dropped to fit the response byte ceiling. Kept
    // separate from `threadCommentsTruncated` so shortened or omitted thread
    // metadata is not reported as truncated comments.
    threadsTruncated: z.boolean().optional(),
  })
  .strict();
export type GitHubPrReviewReviewThreadsResult = z.infer<
  typeof GitHubPrReviewReviewThreadsResultSchema
>;

export const GitHubPrReviewInboxItemSchema = z
  .object({
    owner: z.string().min(1),
    repo: z.string().min(1),
    number: z.number().int().positive(),
    title: z.string(),
    author: GitHubPrReviewAuthorSchema.nullable(),
    isDraft: z.boolean(),
    updatedAt: z.string(),
  })
  .strict();
export type GitHubPrReviewInboxItem = z.infer<typeof GitHubPrReviewInboxItemSchema>;

export const GitHubPrReviewInboxResultSchema = z
  .object({
    items: z.array(GitHubPrReviewInboxItemSchema),
    nextCursor: z.string().nullable(),
  })
  .strict();
export type GitHubPrReviewInboxResult = z.infer<typeof GitHubPrReviewInboxResultSchema>;

export const INBOX_PAGE_SIZE = 25;

export { FILES_MAX_PAGES, FILES_PAGE_SIZE };
export const FILE_LINES_MAX = 500;
/**
 * Byte ceiling for one file read behind the PR-review line procedures. GitHub's
 * contents API inlines a body only up to this size, so it is the cut-off for a
 * file the review surface serves. A larger file answers `too_large`, which the
 * procedures surface as tRPC `PAYLOAD_TOO_LARGE`.
 */
export const FILE_READ_MAX_BYTES = 1024 * 1024;
/** Fixed copy for a file above FILE_READ_MAX_BYTES; safe to show to a caller. */
export const FILE_READ_TOO_LARGE_MESSAGE = `The file exceeds the ${FILE_READ_MAX_BYTES}-byte review read limit.`;
// One listChecks leg reads at most CHECKS_MAX_PAGES × CHECKS_PAGE_SIZE entries
// (5 × 100, GitHub's maximum page size).
export const CHECKS_PAGE_SIZE = 100;
export const CHECKS_MAX_PAGES = 5;
export const REVIEW_THREADS_PAGE_SIZE = 50;
// Comments read with each thread of the first request. One request parses at
// most 50 x 10 = 500 comment bodies; a longer thread needs follow-up requests.
export const REVIEW_THREAD_INITIAL_COMMENTS_PAGE_SIZE = 10;
// Follow-up page size: GitHub's GraphQL connection node limit.
export const REVIEW_THREAD_COMMENTS_PAGE_SIZE = 100;
// Per-thread comment pagination ceiling (1 initial page + at most 4 follow-up
// pages = 410 comments max), matching CHECKS_MAX_PAGES and
// CONVERSATION_COMMENTS_MAX_PAGES.
export const REVIEW_THREAD_COMMENTS_MAX_PAGES = 5;
// Overflow threads whose follow-up comment pages are batched into one aliased
// GraphQL request (5 x 100 = 500 comment bodies at most).
export const REVIEW_THREAD_COMMENTS_BATCH_SIZE = 5;
// Conversation (issue) comments on the first listReviewThreads page only.
// Page size 100, at most 5 pages — same ceiling spirit as bot review-comment
// pagination (bot/platforms/github.ts). Past the cap, the result carries
// `truncated: true` instead of the remaining pages.
export const CONVERSATION_COMMENTS_PAGE_SIZE = 100;
export const CONVERSATION_COMMENTS_MAX_PAGES = 5;
// Cumulative serialized JSON byte ceiling for one listReviewThreads response
// across conversation comments, thread metadata/diffHunks, and review thread
// comments, including JSON key/escape/separator overhead.
export const REVIEW_THREADS_MAX_BYTES = 4 * 1024 * 1024;
// First-page conversation comments are independently capped so a huge issue
// comment thread never starves the review threads of the remainder.
export const CONVERSATION_COMMENTS_MAX_BYTES = 2 * 1024 * 1024;
// Backstop deadline for callers with no mobile procedure budget (mobile
// callers use the shared control-plane read budget instead).
export const REVIEW_THREADS_READ_TIMEOUT_MS = 30_000;
