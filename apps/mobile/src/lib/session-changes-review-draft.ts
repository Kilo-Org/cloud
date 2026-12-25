// Durable Session Changes review drafts: the versioned, scope-bound record
// that the encrypted per-account draft store keeps for one worktree/session
// workspace, plus the restore rules that reject stale or foreign entries.
// Pure — no React, no Expo — so the schema and retention rules run in plain
// Node tests and match the shared worktree review contract.

import {
  getWorktreeReviewCommentsError,
  MAX_WORKTREE_REVIEW_COMMENTS,
  sameWorktreeReviewScope,
  type WorktreeReviewComment,
  worktreeReviewCommentSchema,
} from '@kilocode/app-shared/worktree-review';
import * as z from 'zod';

import { type SessionChangesDraft } from './session-changes-review';

/** Retention window for a stored review draft. */
export const SESSION_CHANGES_REVIEW_DRAFT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The largest serialized review draft the schema accepts: 50 maximum-size
 * comments (each with a 12 KB quote and 4,000-character feedback, worst-case
 * JSON escaping included) plus a pending send prompt, with headroom. The
 * generic 64 KB draft cap would silently drop valid reviews, so review drafts
 * get their own cap; it is high enough that no schema-valid draft exceeds it.
 */
export const SESSION_CHANGES_REVIEW_DRAFT_MAX_BYTES = 16 * 1024 * 1024;

const SESSION_CHANGES_REVIEW_DRAFT_VERSION = 1;

/** The account, organization, workspace and source session a stored draft belongs to. */
type SessionChangesReviewDraftScope = {
  userId: string;
  organizationId: string | undefined;
  workspaceScope: string;
  sourceCloudAgentSessionId: string;
};

const persistedSessionChangesReviewDraftScopeSchema = z.strictObject({
  userId: z.string().min(1).max(1_024),
  organizationId: z.string().min(1).max(1_024).optional(),
  workspaceScope: z.string().min(1).max(1_024),
  sourceCloudAgentSessionId: z.string().min(1).max(1_024),
});

const persistedSessionChangesReviewDraftSendSchema = z.strictObject({
  prompt: z.string().min(1).max(1_000_000),
  messageId: z.string().min(1).max(1_024),
});

const persistedSessionChangesReviewDraftSchema = z.strictObject({
  version: z.literal(SESSION_CHANGES_REVIEW_DRAFT_VERSION),
  savedAt: z.number().int().nonnegative(),
  scope: persistedSessionChangesReviewDraftScopeSchema,
  comments: z.array(worktreeReviewCommentSchema).max(MAX_WORKTREE_REVIEW_COMMENTS),
  pendingSend: persistedSessionChangesReviewDraftSendSchema.optional(),
});

const versionedSessionChangesReviewDraftEnvelopeSchema = z
  .object({ version: z.literal(SESSION_CHANGES_REVIEW_DRAFT_VERSION) })
  .passthrough();

/**
 * Whether a stored value is an envelope of this draft version. The draft
 * store leaves values of another version stored for the build that wrote
 * them, so a version this build does not know never restores or clears.
 */
export function isVersionedSessionChangesReviewDraftEnvelope(
  value: unknown
): value is { version: 1 } {
  return versionedSessionChangesReviewDraftEnvelopeSchema.safeParse(value).success;
}

/**
 * The persisted record for one save: the versioned envelope binds the
 * comments to their account/organization/workspace scope and records when
 * they were saved so a stale entry is discarded on restore.
 */
export function createPersistedSessionChangesReviewDraft(
  draft: SessionChangesDraft,
  scope: SessionChangesReviewDraftScope,
  savedAt: number = Date.now()
) {
  return {
    version: SESSION_CHANGES_REVIEW_DRAFT_VERSION,
    savedAt,
    scope: {
      userId: scope.userId,
      ...(scope.organizationId === undefined ? {} : { organizationId: scope.organizationId }),
      workspaceScope: scope.workspaceScope,
      sourceCloudAgentSessionId: scope.sourceCloudAgentSessionId,
    },
    comments: draft.comments,
    ...(draft.pendingSend === undefined ? {} : { pendingSend: draft.pendingSend }),
  };
}

type SessionChangesReviewDraftRestore =
  | { status: 'restore'; draft: SessionChangesDraft }
  | { status: 'discard'; reason: 'invalid' | 'empty' | 'expired' | 'scope-mismatch' }
  | { status: 'ignore' };

/**
 * Decides what a loaded stored value means for the current scope: restore its
 * comments, clear it when it is empty, invalid, foreign, or older than the
 * retention window, or leave another version's value alone.
 */
export function restoreSessionChangesReviewDraft(
  value: unknown,
  expectedScope: SessionChangesReviewDraftScope,
  now: number = Date.now()
): SessionChangesReviewDraftRestore {
  const parsed = persistedSessionChangesReviewDraftSchema.safeParse(value);
  if (!parsed.success) {
    return isVersionedSessionChangesReviewDraftEnvelope(value)
      ? { status: 'discard', reason: 'invalid' }
      : { status: 'ignore' };
  }
  const stored = parsed.data;
  if (stored.comments.length === 0) {
    return { status: 'discard', reason: 'empty' };
  }
  const comments: WorktreeReviewComment[] = stored.comments.map(comment => ({
    ...comment,
    anchor: {
      ...comment.anchor,
      capture: {
        ...comment.anchor.capture,
        organizationId: comment.anchor.capture.organizationId,
      },
    },
  }));
  if (getWorktreeReviewCommentsError(comments) !== undefined) {
    return { status: 'discard', reason: 'invalid' };
  }
  if (
    stored.scope.sourceCloudAgentSessionId !== expectedScope.sourceCloudAgentSessionId ||
    !sameWorktreeReviewScope(stored.scope, expectedScope) ||
    comments.some(
      comment =>
        !sameWorktreeReviewScope(comment.anchor.capture, expectedScope) ||
        comment.anchor.capture.sourceCloudAgentSessionId !== expectedScope.sourceCloudAgentSessionId
    )
  ) {
    return { status: 'discard', reason: 'scope-mismatch' };
  }
  if (now - stored.savedAt >= SESSION_CHANGES_REVIEW_DRAFT_RETENTION_MS) {
    return { status: 'discard', reason: 'expired' };
  }
  return {
    status: 'restore',
    draft: {
      comments,
      ...(stored.pendingSend === undefined ? {} : { pendingSend: stored.pendingSend }),
    },
  };
}
