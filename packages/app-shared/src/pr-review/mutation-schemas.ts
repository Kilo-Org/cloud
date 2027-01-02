import * as z from 'zod';

// Shared runtime-neutral PR review vocabulary so web validation and mobile UI
// stay aligned with the strings GitHub accepts.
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

export const REVIEW_EVENTS = ['APPROVE', 'REQUEST_CHANGES', 'COMMENT'] as const;
export const ReviewEventSchema = z.enum(REVIEW_EVENTS);
export type ReviewEvent = z.infer<typeof ReviewEventSchema>;

export const MERGE_METHODS = ['merge', 'squash', 'rebase'] as const;
export const MergeMethodSchema = z.enum(MERGE_METHODS);
export type MergeMethod = z.infer<typeof MergeMethodSchema>;

// GitHub's GraphQL `PullRequestAutoMergeMethod` uses different casing from the
// REST `merge_method`, so the two constants stay separate.
export const AUTO_MERGE_METHODS = ['MERGE', 'REBASE', 'SQUASH'] as const;
export const AutoMergeMethodSchema = z.enum(AUTO_MERGE_METHODS);
export type AutoMergeMethod = z.infer<typeof AutoMergeMethodSchema>;

export const REVIEW_SIDES = ['LEFT', 'RIGHT'] as const;
export const ReviewSideSchema = z.enum(REVIEW_SIDES);
export type ReviewSide = z.infer<typeof ReviewSideSchema>;

// A posted PR comment is either an inline review comment or a conversation
// (issue) comment.
export const COMMENT_KINDS = ['review', 'conversation'] as const;
export const CommentKindSchema = z.enum(COMMENT_KINDS);
export type CommentKind = z.infer<typeof CommentKindSchema>;

// Diff anchor shared by comment positions, provider inline comments, and the
// mobile composer route parser.
export const CommentAnchorSchema = z
  .object({
    path: z.string().min(1).max(1024),
    line: z.number().int().positive(),
    side: ReviewSideSchema,
    startLine: z.number().int().positive().optional(),
  })
  .strict()
  .refine(value => value.startLine === undefined || value.startLine <= value.line, {
    message: 'startLine must be <= line',
    path: ['startLine'],
  });
export type CommentAnchor = z.infer<typeof CommentAnchorSchema>;

// Diff position shared by immediate comments and submitReview batches.
export const CommentPositionSchema = CommentAnchorSchema.extend({
  startSide: ReviewSideSchema.optional(),
})
  .strict()
  // A multi-line range requires both startLine and startSide, or neither.
  .refine(value => (value.startLine === undefined) === (value.startSide === undefined), {
    message: 'startLine and startSide must be provided together',
    path: ['startSide'],
  });
export type CommentPosition = z.infer<typeof CommentPositionSchema>;
