/* eslint-disable max-lines -- draft rules, comment verification and file presentation share one pure review contract. */
// The session changes screen's review draft and the anchor it quotes from a
// saved worktree patch. Pure — no React, no Expo — so the draft rules and the
// message format are testable in plain Node and match the web's review exactly
// through `@kilocode/app-shared/worktree-review`.

import {
  addWorktreeReviewComment,
  cloneWorktreeReviewCapture,
  createWorktreeReviewAnchorFromPatch,
  rebaseWorktreeReviewCommentsFromPatch,
  removeWorktreeReviewComment,
  sameWorktreeReviewCapture,
  sameWorktreeReviewContent,
  sameWorktreeReviewScope,
  serializeWorktreeReview,
  updateWorktreeReviewComment,
  type WorktreeReviewAnchor,
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
} from '@kilocode/app-shared/worktree-review';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

type WorktreeChangesOutput =
  inferRouterOutputs<MobileRouter>['cloudAgentNext']['getWorktreeChanges'];
export type SessionChangesSnapshot = NonNullable<WorktreeChangesOutput['snapshot']>;
export type SessionChangesFile = SessionChangesSnapshot['files'][number];
export type SessionChangesFileResult =
  inferRouterOutputs<MobileRouter>['cloudAgentNext']['getWorktreeFile'];

export type SessionChangesDraft = { comments: WorktreeReviewComment[] };

export const EMPTY_SESSION_CHANGES_DRAFT: SessionChangesDraft = { comments: [] };

/** A file's identity inside one snapshot: the same path may be listed twice, once per scope. */
export function sessionChangesFileKey(file: { path: string; scope?: string }): string {
  return file.scope === undefined ? file.path : `${file.scope}\0${file.path}`;
}

/**
 * Why review comments are not offered. `read-only` is a session with no Cloud
 * Agent (nothing to send to); `no-agent-model` means the session has no agent
 * and model that could receive the review.
 */
export type SessionChangesReviewBlock = { kind: 'read-only' } | { kind: 'no-agent-model' };

export function getSessionChangesReviewBlock({
  cloudAgentSessionId,
  mode,
  model,
}: {
  cloudAgentSessionId: string | null;
  mode: string | undefined;
  model: string | undefined;
}): SessionChangesReviewBlock | undefined {
  if (cloudAgentSessionId === null) {
    return { kind: 'read-only' };
  }
  if (!mode || !model) {
    return { kind: 'no-agent-model' };
  }
  return undefined;
}

/**
 * The capture a review comment records: the snapshot's revision and comparison
 * for the listed file, plus the account and workspace the session belongs to.
 */
export function sessionChangesCaptureForFile({
  userId,
  organizationId,
  cloudAgentSessionId,
  worktreeId,
  snapshot,
  file,
}: {
  userId: string;
  organizationId: string | undefined;
  cloudAgentSessionId: string;
  worktreeId: string | null | undefined;
  snapshot: SessionChangesSnapshot;
  file: { path: string; scope?: SessionChangesFile['scope'] };
}): WorktreeReviewCapture | null {
  const listed = snapshot.files.find(
    entry => entry.path === file.path && entry.scope === file.scope
  );
  if (listed === undefined) {
    return null;
  }
  return {
    userId,
    organizationId,
    workspaceScope: worktreeId ? `worktree:${worktreeId}` : `session:${cloudAgentSessionId}`,
    sourceCloudAgentSessionId: cloudAgentSessionId,
    revision: listed.revision,
    ...(listed.scope === undefined ? {} : { scope: listed.scope }),
    capturedAt: snapshot.capturedAt,
    comparison: snapshot.comparison,
  };
}

/**
 * Comments whose saved capture no longer matches the session's current one: the
 * capture moved since they were written, so the quote and line number the agent
 * would receive are no longer provably current. Verification re-anchors such a
 * comment from the updated saved patch or reports it unapplied/unverified before
 * the review can be sent.
 *
 * A refresh that changes no file moves `capturedAt` only, which is still
 * current: the comparison is `sameWorktreeReviewContent`, the same identity the
 * web applies without rebasing a comment.
 */
export function sessionChangesStaleCommentIds({
  draft,
  snapshot,
  userId,
  organizationId,
  cloudAgentSessionId,
  worktreeId,
}: {
  draft: SessionChangesDraft;
  snapshot: SessionChangesSnapshot | null;
  userId: string | undefined;
  organizationId: string | undefined;
  cloudAgentSessionId: string | null;
  worktreeId: string | null | undefined;
}): ReadonlySet<string> {
  const stale = new Set<string>();
  if (snapshot === null || cloudAgentSessionId === null || userId === undefined) {
    return stale;
  }
  for (const comment of draft.comments) {
    const scope = comment.anchor.capture.scope;
    const current = sessionChangesCaptureForFile({
      userId,
      organizationId,
      cloudAgentSessionId,
      worktreeId,
      snapshot,
      file: { path: comment.anchor.path, ...(scope === undefined ? {} : { scope }) },
    });
    if (current === null || !sameWorktreeReviewContent(comment.anchor.capture, current)) {
      stale.add(comment.id);
    }
  }
  return stale;
}

/** The temporary UI state a stale comment can carry while it is verified. */
export type SessionChangesCommentStatus = 'verifying' | 'unapplied' | 'unverified';

/** The outcome of checking one stale review comment against the saved patch. */
export type SessionChangesCommentVerification =
  | { status: 'applied'; comment: WorktreeReviewComment }
  | { status: 'unapplied' }
  | { status: 'unverified' };

type SessionChangesVerificationFetchInput = {
  cloudAgentSessionId: string;
  organizationId: string | undefined;
  path: string;
  expectedRevision: number;
  scope?: SessionChangesFile['scope'];
};

/**
 * The capture a comment belongs to in the current snapshot, or null when the
 * snapshot, identity, or file is not available.
 */
export function sessionChangesCurrentCaptureForComment({
  comment,
  snapshot,
  userId,
  organizationId,
  cloudAgentSessionId,
  worktreeId,
}: {
  comment: WorktreeReviewComment;
  snapshot: SessionChangesSnapshot | null;
  userId: string | undefined;
  organizationId: string | undefined;
  cloudAgentSessionId: string | null;
  worktreeId: string | null | undefined;
}): WorktreeReviewCapture | null {
  if (snapshot === null || cloudAgentSessionId === null || userId === undefined) {
    return null;
  }
  const scope = comment.anchor.capture.scope;
  return sessionChangesCaptureForFile({
    userId,
    organizationId,
    cloudAgentSessionId,
    worktreeId,
    snapshot,
    file: { path: comment.anchor.path, ...(scope === undefined ? {} : { scope }) },
  });
}

function isSessionChangesFileAbsent(
  comment: WorktreeReviewComment,
  snapshot: SessionChangesSnapshot
): boolean {
  const capture = comment.anchor.capture;
  if (snapshot.truncated || snapshot.revision < capture.revision) {
    return false;
  }
  if (capture.scope === undefined) {
    return !snapshot.files.some(file => file.path === comment.anchor.path);
  }
  return !snapshot.files.some(
    file =>
      file.path === comment.anchor.path &&
      (file.scope === capture.scope || file.scope === undefined)
  );
}

/**
 * Verifies review comments against the current snapshot. Comments whose quoted
 * lines still uniquely match the saved patch are re-anchored and reported as
 * applied; comments whose file is absent from a non-truncated current-or-newer
 * snapshot or whose quoted lines no longer uniquely apply are unapplied; any
 * read or snapshot gap leaves the comment retryable instead of dropping it.
 * Reads are grouped by file path, revision, and scope.
 */
export async function verifySessionChangesComments({
  comments,
  snapshot,
  userId,
  organizationId,
  cloudAgentSessionId,
  worktreeId,
  fetchFile,
}: {
  comments: readonly WorktreeReviewComment[];
  snapshot: SessionChangesSnapshot | null;
  userId: string | undefined;
  organizationId: string | undefined;
  cloudAgentSessionId: string | null;
  worktreeId: string | null | undefined;
  fetchFile: (
    input: SessionChangesVerificationFetchInput
  ) => Promise<SessionChangesFileResult | undefined>;
}): Promise<SessionChangesCommentVerification[]> {
  const results: SessionChangesCommentVerification[] = comments.map(() => ({
    status: 'unverified',
  }));
  if (snapshot === null || cloudAgentSessionId === null || userId === undefined) {
    return results;
  }
  type Group = {
    path: string;
    revision: number;
    scope?: SessionChangesFile['scope'];
    capture: WorktreeReviewCapture;
    entries: { index: number; comment: WorktreeReviewComment }[];
  };
  const groups = new Map<string, Group>();
  const queueVerification = (
    index: number,
    comment: WorktreeReviewComment,
    current: WorktreeReviewCapture
  ): void => {
    if (sameWorktreeReviewContent(comment.anchor.capture, current)) {
      results[index] = {
        status: 'applied',
        comment: sameWorktreeReviewCapture(comment.anchor.capture, current)
          ? comment
          : {
              ...comment,
              anchor: { ...comment.anchor, capture: cloneWorktreeReviewCapture(current) },
            },
      };
      return;
    }
    const scope = comment.anchor.capture.scope;
    const listed = snapshot.files.find(
      file => file.path === comment.anchor.path && file.scope === scope
    );
    if (listed === undefined) {
      return;
    }
    const key = JSON.stringify([
      current.sourceCloudAgentSessionId,
      listed.path,
      listed.revision,
      listed.scope ?? null,
    ]);
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        path: listed.path,
        revision: listed.revision,
        scope: listed.scope,
        capture: current,
        entries: [],
      };
      groups.set(key, group);
    }
    group.entries.push({ index, comment });
  };
  for (const [index, comment] of comments.entries()) {
    const current = sessionChangesCurrentCaptureForComment({
      comment,
      snapshot,
      userId,
      organizationId,
      cloudAgentSessionId,
      worktreeId,
    });
    if (current === null) {
      results[index] = isSessionChangesFileAbsent(comment, snapshot)
        ? { status: 'unapplied' }
        : { status: 'unverified' };
    } else if (
      comment.anchor.capture.sourceCloudAgentSessionId === current.sourceCloudAgentSessionId &&
      sameWorktreeReviewScope(comment.anchor.capture, current)
    ) {
      queueVerification(index, comment, current);
    }
  }
  await Promise.all(
    [...groups.values()].map(async group => {
      let result: SessionChangesFileResult | undefined = undefined;
      try {
        result = await fetchFile({
          cloudAgentSessionId,
          organizationId,
          path: group.path,
          expectedRevision: group.revision,
          ...(group.scope === undefined ? {} : { scope: group.scope }),
        });
      } catch {
        return;
      }
      if (result === undefined) {
        return;
      }
      if (result.status !== 'available' && result.status !== 'omitted') {
        return;
      }
      if (
        result.file.path !== group.path ||
        result.file.scope !== group.scope ||
        result.file.revision !== group.revision
      ) {
        return;
      }
      if (result.file.diff.status !== 'available') {
        return;
      }
      const rebased = rebaseWorktreeReviewCommentsFromPatch({
        comments: group.entries.map(entry => entry.comment),
        capture: group.capture,
        path: group.path,
        patch: result.file.diff.patch,
      });
      for (const [offset, entry] of group.entries.entries()) {
        const updated = rebased[offset];
        if (updated !== undefined) {
          results[entry.index] =
            updated !== entry.comment
              ? { status: 'applied', comment: updated }
              : { status: 'unapplied' };
        }
      }
    })
  );
  return results;
}

export function sessionChangesAnchorForLine({
  capture,
  path,
  patch,
  line,
}: {
  capture: WorktreeReviewCapture;
  path: string;
  patch: string;
  line: { side: 'deletions' | 'additions'; lineNumber: number };
}): { ok: true; anchor: WorktreeReviewAnchor } | { ok: false; error: string } {
  const result = createWorktreeReviewAnchorFromPatch({ capture, path, patch, line });
  return result.ok ? { ok: true, anchor: result.value } : result;
}

export function addSessionChangesComment(
  draft: SessionChangesDraft,
  comment: WorktreeReviewComment
): { ok: true; draft: SessionChangesDraft } | { ok: false; error: string } {
  const result = addWorktreeReviewComment(draft.comments, comment);
  return result.ok ? { ok: true, draft: { comments: result.value } } : result;
}

export function updateSessionChangesComment(
  draft: SessionChangesDraft,
  id: string,
  text: string
): { ok: true; draft: SessionChangesDraft } | { ok: false; error: string } {
  const result = updateWorktreeReviewComment(draft.comments, id, text);
  return result.ok ? { ok: true, draft: { comments: result.value } } : result;
}

export function removeSessionChangesComment(
  draft: SessionChangesDraft,
  id: string
): SessionChangesDraft {
  return { comments: removeWorktreeReviewComment(draft.comments, id) };
}

export function sessionChangesCommentsForFile(
  draft: SessionChangesDraft,
  file: { path: string; scope?: SessionChangesFile['scope'] }
): WorktreeReviewComment[] {
  return draft.comments.filter(
    comment => comment.anchor.path === file.path && comment.anchor.capture.scope === file.scope
  );
}

/** A review send: its prompt and the message id the worker dedupes it by. */
export type SessionChangesReviewSend = { prompt: string; messageId: string };

/**
 * The send for a prompt, keeping the message id of the previous send while the
 * prompt is unchanged. A failed send can be retried, and the worker dedupes a
 * retry by its message id, so an ambiguous failure must not mint a second turn;
 * a changed draft is a different message and mints a new id.
 */
export function sessionChangesReviewSend(
  previous: SessionChangesReviewSend | null,
  prompt: string,
  mintMessageId: () => string
): SessionChangesReviewSend {
  const messageId = previous?.prompt === prompt ? previous.messageId : mintMessageId();
  return { prompt, messageId };
}

/** The one message a whole draft becomes, formatted by the shared serializer. */
export function buildSessionChangesReviewPrompt(
  draft: SessionChangesDraft,
  options: { overall?: string } = {}
): { ok: true; prompt: string } | { ok: false; error: string } {
  const result = serializeWorktreeReview(draft.comments, options);
  return result.ok ? { ok: true, prompt: result.value } : result;
}

/**
 * The patch a file result carries, or why it cannot be shown. A `stale` result
 * means the session produced a newer snapshot, so the file must be fetched
 * again against the revision the list now shows.
 */
export type SessionChangesFilePatch =
  | { status: 'available'; patch: string }
  | { status: 'unavailable'; reason: string }
  | { status: 'stale' }
  | { status: 'not-captured' }
  | { status: 'no-longer-listed' };

export function sessionChangesFilePatch(
  result: SessionChangesFileResult | undefined
): SessionChangesFilePatch | null {
  if (result === undefined) {
    return null;
  }
  if (result.status === 'available' || result.status === 'omitted') {
    return result.file.diff.status === 'available'
      ? { status: 'available', patch: result.file.diff.patch }
      : { status: 'unavailable', reason: result.file.diff.reason };
  }
  if (result.status === 'stale') {
    return { status: 'stale' };
  }
  if (result.status === 'not_captured') {
    return { status: 'not-captured' };
  }
  return { status: 'no-longer-listed' };
}
