import * as z from 'zod';

// Single source of truth for the GitHub reaction enum so Zod validation and
// GraphQL variable builders stay aligned with what the GitHub GraphQL API
// actually accepts. GitHub rejects unknown content strings with a 400.
export const REACTION_CONTENTS = [
  'THUMBS_UP',
  'THUMBS_DOWN',
  'LAUGH',
  'HOORAY',
  'CONFUSED',
  'HEART',
  'ROCKET',
  'EYES',
] as const;
export const ReactionContentSchema = z.enum(REACTION_CONTENTS);
export type ReactionContent = z.infer<typeof ReactionContentSchema>;

// `pulls.createReview.event` — the only three legal values for a batch submit.
export const REVIEW_EVENTS = ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'] as const;
export const ReviewEventSchema = z.enum(REVIEW_EVENTS);
export type ReviewEvent = z.infer<typeof ReviewEventSchema>;

// `pulls.merge.merge_method` — the three merge strategies surfaced to the UI.
export const MERGE_METHODS = ['merge', 'squash', 'rebase'] as const;
export const MergeMethodSchema = z.enum(MERGE_METHODS);
export type MergeMethod = z.infer<typeof MergeMethodSchema>;

// GitHub's `PullRequestAutoMergeMethod` (GraphQL) — independent of the REST
// `merge_method` casing above, so we keep a separate constant.
export const AUTO_MERGE_METHODS = ['MERGE', 'REBASE', 'SQUASH'] as const;
export const AutoMergeMethodSchema = z.enum(AUTO_MERGE_METHODS);
export type AutoMergeMethod = z.infer<typeof AutoMergeMethodSchema>;

// Diff side used by both single-line comments and multi-line review comments.
export const ReviewSideSchema = z.enum(['LEFT', 'RIGHT']);
export type ReviewSide = z.infer<typeof ReviewSideSchema>;

// A single position on a diff — used for both an immediate single comment and
// one entry inside the `submitReview` batch. `startLine`/`startSide` are only
// set for multi-line (range) comments.
export const CommentPositionSchema = z
  .object({
    path: z.string().min(1).max(1024),
    line: z.number().int().positive(),
    side: ReviewSideSchema,
    startLine: z.number().int().positive().optional(),
    startSide: ReviewSideSchema.optional(),
  })
  .strict()
  .refine(value => value.startLine === undefined || value.startLine <= value.line, {
    message: 'startLine must be <= line',
    path: ['startLine'],
  })
  // A multi-line range requires BOTH startLine and startSide (or neither);
  // GitHub rejects a partially specified range.
  .refine(value => (value.startLine === undefined) === (value.startSide === undefined), {
    message: 'startLine and startSide must be provided together',
    path: ['startSide'],
  });
export type CommentPosition = z.infer<typeof CommentPositionSchema>;
