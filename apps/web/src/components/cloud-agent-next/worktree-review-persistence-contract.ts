import { z } from 'zod';
import {
  MAX_WORKTREE_REVIEW_COMMENT_LENGTH,
  MAX_WORKTREE_REVIEW_COMMENTS,
  worktreeReviewAnchorSchema,
  worktreeReviewCommentSchema,
  type WorktreeReviewAnchor,
  type WorktreeReviewComment,
} from '@kilocode/app-shared/worktree-review';

function normalizeAnchor(anchor: z.infer<typeof worktreeReviewAnchorSchema>): WorktreeReviewAnchor {
  return {
    ...anchor,
    capture: {
      ...anchor.capture,
      organizationId: anchor.capture.organizationId,
    },
  };
}

const persistedWorktreeReviewAnchorSchema = worktreeReviewAnchorSchema.transform(normalizeAnchor);

const persistedWorktreeReviewCommentSchema = worktreeReviewCommentSchema.transform(
  (comment): WorktreeReviewComment => ({
    ...comment,
    anchor: normalizeAnchor(comment.anchor),
  })
);

export const persistedWorktreeReviewEditorSchema = z
  .object({
    commentId: z.string().min(1).max(1_024).optional(),
    anchor: persistedWorktreeReviewAnchorSchema,
    text: z.string().max(MAX_WORKTREE_REVIEW_COMMENT_LENGTH),
  })
  .strict();

const persistedWorktreeReviewContentShape = {
  version: z.literal(1),
  comments: z.array(persistedWorktreeReviewCommentSchema).max(MAX_WORKTREE_REVIEW_COMMENTS),
  editor: persistedWorktreeReviewEditorSchema.nullable(),
  overall: z.string().max(MAX_WORKTREE_REVIEW_COMMENT_LENGTH),
  destinationKiloSessionId: z.string().min(1).max(1_024).nullable(),
  allowOlderCapture: z.boolean(),
};
export const persistedWorktreeReviewDraftSchema = z
  .object({
    ...persistedWorktreeReviewContentShape,
    savedAt: z.number().int().nonnegative().optional(),
  })
  .strict();

export type StoredWorktreeReviewDraft = z.infer<typeof persistedWorktreeReviewDraftSchema>;
export type PersistedWorktreeReviewDraft = Omit<StoredWorktreeReviewDraft, 'savedAt'>;

export const PERSISTED_WORKTREE_REVIEW_DRAFT_KEYS = Object.keys(
  persistedWorktreeReviewContentShape
) as Array<keyof PersistedWorktreeReviewDraft>;
export const EMPTY_PERSISTED_WORKTREE_REVIEW_DRAFT: PersistedWorktreeReviewDraft = {
  version: 1,
  comments: [],
  editor: null,
  overall: '',
  destinationKiloSessionId: null,
  allowOlderCapture: false,
};
export function projectPersistedWorktreeReviewDraft(
  source: Omit<PersistedWorktreeReviewDraft, 'version' | 'comments'> & {
    version?: 1;
    comments: readonly WorktreeReviewComment[];
  }
): PersistedWorktreeReviewDraft {
  const projected: Record<string, unknown> = { version: 1 };
  for (const key of PERSISTED_WORKTREE_REVIEW_DRAFT_KEYS) {
    if (key !== 'version') projected[key] = (source as Record<string, unknown>)[key];
  }
  return {
    ...(projected as unknown as PersistedWorktreeReviewDraft),
    comments: [...source.comments],
  };
}
