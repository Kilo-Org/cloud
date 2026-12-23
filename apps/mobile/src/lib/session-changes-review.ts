/* eslint-disable max-lines -- the review draft, anchor formation, refreshed-diff verification and its retryable result contract share one pure module */
// The session changes screen's review draft and the anchor it quotes from a
// saved worktree patch. Pure — no React, no Expo — so the draft rules and the
// message format are testable in plain Node and match the web's review exactly
// through `@kilocode/app-shared/worktree-review`.

import {
  addWorktreeReviewComment,
  createWorktreeReviewAnchorFromPatch,
  rebaseWorktreeReviewCommentsFromPatch,
  removeWorktreeReviewComment,
  sameWorktreeReviewContent,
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
 * would receive are no longer provably current. The review screen re-verifies
 * these against the refreshed patch and blocks sending until each one is
 * re-anchored or removed.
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

/** The review sheet's verification phase for comments anchored to older captures. */
export type SessionChangesReviewVerificationState =
  | { status: 'idle' }
  | { status: 'verifying'; commentIds: readonly string[] }
  | { status: 'verified'; unappliedCommentIds: ReadonlySet<string> }
  | { status: 'unverified'; unappliedCommentIds: ReadonlySet<string> };

type SessionChangesReviewVerification =
  | { status: 'applied'; comment: WorktreeReviewComment }
  | { status: 'unapplied' }
  | { status: 'unverified' };

/**
 * Whether a comment's file is missing from a newer, complete snapshot. A
 * truncated snapshot omission or an older snapshot says nothing about the
 * current diff, so those stay unverified instead of unapplied.
 */
export function isSessionChangesReviewFileAbsent(
  comment: WorktreeReviewComment,
  snapshot: SessionChangesSnapshot | null
): boolean {
  if (
    snapshot === null ||
    snapshot.truncated ||
    snapshot.revision < comment.anchor.capture.revision
  ) {
    return false;
  }
  const scope = comment.anchor.capture.scope;
  return !snapshot.files.some(
    file =>
      file.path === comment.anchor.path &&
      (scope === undefined
        ? file.scope === undefined
        : file.scope === scope || file.scope === undefined)
  );
}

type SessionChangesReviewVerificationFetchInput = {
  path: string;
  revision: number;
  scope?: SessionChangesFile['scope'];
};

type SessionChangesReviewFileFetcher = (
  input: SessionChangesReviewVerificationFetchInput
) => Promise<SessionChangesFileResult>;

type SessionChangesReviewVerificationGroup = {
  capture: WorktreeReviewCapture;
  path: string;
  revision: number;
  scope?: SessionChangesFile['scope'];
  entries: { index: number; comment: WorktreeReviewComment }[];
};

/**
 * Verifies stale comments against the refreshed snapshot: comments whose
 * quoted lines still match the current patch are returned re-anchored with
 * `status: 'applied'`, comments that no longer apply are `unapplied`, and
 * comments whose verification could not complete are `unverified`.
 */
export async function verifySessionChangesReviewComments({
  comments,
  snapshot,
  userId,
  organizationId,
  cloudAgentSessionId,
  worktreeId,
  fetchFile,
  maxConcurrency,
}: {
  comments: readonly WorktreeReviewComment[];
  snapshot: SessionChangesSnapshot | null;
  userId: string | undefined;
  organizationId: string | undefined;
  cloudAgentSessionId: string | null;
  worktreeId: string | null | undefined;
  fetchFile: SessionChangesReviewFileFetcher;
  maxConcurrency?: number;
}): Promise<SessionChangesReviewVerification[]> {
  const results: SessionChangesReviewVerification[] = comments.map(() => ({
    status: 'unverified',
  }));
  if (snapshot === null || cloudAgentSessionId === null || userId === undefined) {
    return results;
  }
  const groups = new Map<string, SessionChangesReviewVerificationGroup>();
  for (const [index, comment] of comments.entries()) {
    const scope = comment.anchor.capture.scope;
    const capture = sessionChangesCaptureForFile({
      userId,
      organizationId,
      cloudAgentSessionId,
      worktreeId,
      snapshot,
      file: { path: comment.anchor.path, ...(scope === undefined ? {} : { scope }) },
    });
    if (capture === null) {
      results[index] = isSessionChangesReviewFileAbsent(comment, snapshot)
        ? { status: 'unapplied' }
        : { status: 'unverified' };
    } else if (sameWorktreeReviewContent(comment.anchor.capture, capture)) {
      results[index] = { status: 'applied', comment };
    } else {
      const key = JSON.stringify([
        capture.sourceCloudAgentSessionId,
        comment.anchor.path,
        capture.revision,
        capture.scope ?? null,
      ]);
      let group = groups.get(key);
      if (group === undefined) {
        group = {
          capture,
          path: comment.anchor.path,
          revision: capture.revision,
          scope: capture.scope,
          entries: [],
        };
        groups.set(key, group);
      }
      group.entries.push({ index, comment });
    }
  }
  const groupList = [...groups.values()];
  const fetchGroupFile = async (
    group: SessionChangesReviewVerificationGroup
  ): Promise<SessionChangesFileResult | undefined> => {
    try {
      return await fetchFile({
        path: group.path,
        revision: group.revision,
        ...(group.scope === undefined ? {} : { scope: group.scope }),
      });
    } catch {
      return undefined;
    }
  };
  const verifyGroup = async (group: SessionChangesReviewVerificationGroup) => {
    const fileResult = await fetchGroupFile(group);
    if (fileResult === undefined) {
      return;
    }
    if (
      (fileResult.status === 'available' || fileResult.status === 'omitted') &&
      (fileResult.file.path !== group.path ||
        fileResult.file.revision !== group.revision ||
        fileResult.file.scope !== group.scope)
    ) {
      return;
    }
    const patch = sessionChangesFilePatch(fileResult);
    if (patch === null) {
      return;
    }
    if (patch.status === 'no-longer-listed') {
      for (const entry of group.entries) {
        results[entry.index] = { status: 'unapplied' };
      }
      return;
    }
    if (patch.status !== 'available') {
      return;
    }
    const groupComments = group.entries.map(entry => entry.comment);
    const rebased = rebaseWorktreeReviewCommentsFromPatch({
      comments: groupComments,
      capture: group.capture,
      path: group.path,
      patch: patch.patch,
    });
    for (const [offset, entry] of group.entries.entries()) {
      const original = groupComments[offset];
      if (original !== undefined) {
        const updated = rebased[offset];
        results[entry.index] =
          updated !== undefined && updated !== original
            ? { status: 'applied', comment: updated }
            : { status: 'unapplied' };
      }
    }
  };
  const workerCount = Math.max(
    1,
    Math.min(groupList.length, Math.floor(maxConcurrency ?? groupList.length))
  );
  if (groupList.length > 0) {
    let next = 0;
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        for (let group = groupList[next]; group !== undefined; group = groupList[next]) {
          next += 1;
          // eslint-disable-next-line no-await-in-loop -- each worker drains its bounded slice one file at a time
          await verifyGroup(group);
        }
      })
    );
  }
  return results;
}
