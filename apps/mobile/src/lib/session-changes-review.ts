/* eslint-disable max-lines -- draft rules, comment verification and file presentation share one pure review contract. */
// The session changes screen's review draft and the anchor it quotes from a
// saved worktree patch. Pure — no React, no Expo — so the draft rules and the
// message format are testable in plain Node and match the web's review exactly
// through `@kilocode/app-shared/worktree-review`.

import {
  addWorktreeReviewComment,
  cloneWorktreeReviewCapture,
  createWorktreeReviewAnchorFromPatch,
  createWorktreeReviewAnchorFromQuoteLine,
  deriveWorktreeReviewRange,
  getWorktreeReviewAnchorError,
  getWorktreeReviewCaptureError,
  getWorktreeReviewCommentsError,
  isValidWorktreeReviewPath,
  removeWorktreeReviewComment,
  sameWorktreeReviewCapture,
  sameWorktreeReviewContent,
  sameWorktreeReviewScope,
  serializeWorktreeReview,
  updateWorktreeReviewComment,
  type WorktreeReviewAnchor,
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
  worktreeReviewCommentSchema,
  type WorktreeReviewQuoteLine,
} from '@kilocode/app-shared/worktree-review';
import {
  isBuiltinAgentMode,
  normalizeLegacyAgentMode,
  resolvePinnedAgentModel,
} from '@kilocode/app-shared/agent-profile';
import { isControlPlaneSessionId } from '@kilocode/session-ingest-contracts';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import * as z from 'zod';

import {
  diffLineNumber,
  type ParsedDiffLine,
  type ParsedPatch,
} from './pr-review/diff/parse-patch';

type WorktreeChangesOutput =
  inferRouterOutputs<MobileRouter>['cloudAgentNext']['getWorktreeChanges'];
export type SessionChangesSnapshot = NonNullable<WorktreeChangesOutput['snapshot']>;
export type SessionChangesFile = SessionChangesSnapshot['files'][number];
export type SessionChangesFileResult =
  inferRouterOutputs<MobileRouter>['cloudAgentNext']['getWorktreeFile'];

export type SessionChangesDraft = { comments: WorktreeReviewComment[] };

const sessionChangesDraftSchema = z
  .object({ comments: z.array(worktreeReviewCommentSchema) })
  .strict();

/**
 * A quote line resolved from a specific saved patch. The patch is carried so a
 * stale quote from another patch can never anchor against the current one.
 */
export type SessionChangesResolvedQuoteLine = {
  patch: string;
  line: WorktreeReviewQuoteLine;
};

/** The review side a diff row or anchor points at. */
export type SessionChangesReviewSide = 'deletions' | 'additions';

/** The side and line number one parsed diff row maps to in the review. */
export type SessionChangesReviewLinePosition = {
  side: SessionChangesReviewSide;
  lineNumber: number;
};

/** A tapped diff line, optionally carrying the quote resolved from already-parsed rows. */
export type SessionChangesReviewLine = SessionChangesReviewLinePosition & {
  quoteLine?: SessionChangesResolvedQuoteLine;
};

/**
 * The review position of a parsed diff row, using `diffLineNumber` as the one
 * line-number rule and putting deleted rows on the deletions side.
 */
export function sessionChangesReviewLineForParsedLine(
  line: ParsedDiffLine
): SessionChangesReviewLinePosition | null {
  const lineNumber = diffLineNumber(line);
  return lineNumber === undefined
    ? null
    : { side: line.type === 'del' ? 'deletions' : 'additions', lineNumber };
}

/** The canonical lookup key for a review side and line number. */
export function sessionChangesReviewLineKey(
  side: SessionChangesReviewSide,
  lineNumber: number
): string {
  return `${side}:${lineNumber}`;
}

export const EMPTY_SESSION_CHANGES_DRAFT: SessionChangesDraft = { comments: [] };

/** The workspace scope a review draft's comments are captured under. */
export function sessionChangesReviewWorkspaceScope({
  cloudAgentSessionId,
  worktreeId,
}: {
  cloudAgentSessionId: string;
  worktreeId: string | null | undefined;
}): string {
  return worktreeId ? `worktree:${worktreeId}` : `session:${cloudAgentSessionId}`;
}

/**
 * The storage scope for a Session Changes review draft. Unlike the shared
 * worktree capture scope, a draft is always session-scoped so two sessions on
 * the same worktree never read, overwrite, or clear each other's draft.
 */
export function sessionChangesReviewDraftScope({
  cloudAgentSessionId,
  worktreeId,
}: {
  cloudAgentSessionId: string;
  worktreeId: string | null | undefined;
}): string {
  return worktreeId
    ? `worktree:${worktreeId}:session:${cloudAgentSessionId}`
    : `session:${cloudAgentSessionId}`;
}

/**
 * Shape and scope guard for a stored Session Changes review draft. Comments
 * must match the shared review schema and validation rules, and every comment
 * must belong to the account, organization, workspace, and Cloud Agent session
 * being restored.
 */
export function isSessionChangesDraftForScope(
  value: unknown,
  scope: {
    userId: string;
    organizationId?: string | undefined;
    workspaceScope: string;
    cloudAgentSessionId?: string | undefined;
  }
): value is SessionChangesDraft {
  const parsed = sessionChangesDraftSchema.safeParse(value);
  if (!parsed.success) {
    return false;
  }
  const comments = parsed.data.comments as WorktreeReviewComment[];
  for (const comment of comments) {
    if (!sameWorktreeReviewScope(comment.anchor.capture, scope)) {
      return false;
    }
    if (
      scope.cloudAgentSessionId !== undefined &&
      comment.anchor.capture.sourceCloudAgentSessionId !== scope.cloudAgentSessionId
    ) {
      return false;
    }
  }
  return getWorktreeReviewCommentsError(comments) === undefined;
}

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
    workspaceScope: sessionChangesReviewWorkspaceScope({ cloudAgentSessionId, worktreeId }),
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
    return new Set(draft.comments.map(comment => comment.id));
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

type SessionChangesPatchRow = {
  kind: 'addition' | 'deletion' | 'context';
  lineNumber: number;
  text: string;
  hunk: number;
  unifiedIndex: number;
};

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const NO_NEWLINE_MARKER = String.raw`\ No newline at end of file`;

/** Every line of a unified patch as a review row, with the saved line text exactly. */
function collectSessionChangesPatchRows(patch: string): SessionChangesPatchRow[] {
  const rows: SessionChangesPatchRow[] = [];
  let oldLine = 0;
  let newLine = 0;
  let hunk = -1;
  let unifiedIndex = 0;
  let inHunk = false;
  for (const rawLine of patch.split('\n')) {
    const header = HUNK_HEADER_PATTERN.exec(rawLine);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      hunk += 1;
      inHunk = true;
    } else if (inHunk && rawLine === NO_NEWLINE_MARKER) {
      const lastIndex = rows.length - 1;
      const previous = rows.at(lastIndex);
      if (previous !== undefined) {
        rows[lastIndex] = { ...previous, text: previous.text.replace(/\n$/, '') };
      }
    } else if (inHunk) {
      const marker = rawLine[0];
      if (marker !== undefined && [' ', '+', '-'].includes(marker)) {
        const text = `${rawLine.slice(1)}\n`;
        if (marker === ' ') {
          rows.push({ kind: 'context', lineNumber: newLine, text, hunk, unifiedIndex });
          unifiedIndex += 1;
          oldLine += 1;
          newLine += 1;
        } else if (marker === '+') {
          rows.push({ kind: 'addition', lineNumber: newLine, text, hunk, unifiedIndex });
          unifiedIndex += 1;
          newLine += 1;
        } else {
          rows.push({ kind: 'deletion', lineNumber: oldLine, text, hunk, unifiedIndex });
          unifiedIndex += 1;
          oldLine += 1;
        }
      }
    }
  }
  return rows;
}

/**
 * The review quote line for a row that the diff view has already parsed. The
 * saved patch format terminates every line with a newline unless the row was
 * marked as having no newline at end of file.
 */
export function sessionChangesQuoteLineFromParsedLine(
  line: ParsedDiffLine
): WorktreeReviewQuoteLine | null {
  const position = sessionChangesReviewLineForParsedLine(line);
  if (position === null || !Number.isSafeInteger(position.lineNumber) || position.lineNumber <= 0) {
    return null;
  }
  const lineNumber = position.lineNumber;
  let kind: WorktreeReviewQuoteLine['kind'] = 'context';
  if (line.type === 'add') {
    kind = 'addition';
  } else if (line.type === 'del') {
    kind = 'deletion';
  }
  return {
    lineNumber,
    kind,
    text: line.noNewlineAtEndOfFile ? line.text : `${line.text}\n`,
  };
}

/**
 * Quote lines for every row of a parsed patch, keyed by review side and line
 * number. Returns an empty map for CRLF patches: the diff parser strips `\r`,
 * so those rows cannot be quoted from parsed text without diverging from the
 * saved patch, and the review hook resolves them from the raw patch instead.
 */
export function sessionChangesQuoteLinesForParsedPatch(
  patch: string,
  parsed: ParsedPatch
): ReadonlyMap<string, SessionChangesResolvedQuoteLine> {
  const index = new Map<string, SessionChangesResolvedQuoteLine>();
  if (patch.includes('\r')) {
    return index;
  }
  for (const hunk of parsed.hunks) {
    for (const line of hunk.lines) {
      const position = sessionChangesReviewLineForParsedLine(line);
      const quoteLine = sessionChangesQuoteLineFromParsedLine(line);
      if (position !== null && quoteLine !== null) {
        const key = sessionChangesReviewLineKey(position.side, position.lineNumber);
        if (!index.has(key)) {
          index.set(key, { patch, line: quoteLine });
        }
      }
    }
  }
  return index;
}

/** An O(1) row lookup for a patch, keyed by review side and line number. */
export function sessionChangesQuoteLineIndexFromPatch(
  patch: string
): ReadonlyMap<string, WorktreeReviewQuoteLine> {
  const index = new Map<string, WorktreeReviewQuoteLine>();
  for (const row of collectSessionChangesPatchRows(patch)) {
    const side = row.kind === 'deletion' ? 'deletions' : 'additions';
    const key = sessionChangesReviewLineKey(side, row.lineNumber);
    if (!index.has(key)) {
      index.set(key, { lineNumber: row.lineNumber, kind: row.kind, text: row.text });
    }
  }
  return index;
}

function normalizeReviewQuoteText(text: string): string {
  return text.replaceAll(/\s+/g, '');
}

function isContiguousQuoteMatch(
  rows: readonly SessionChangesPatchRow[],
  start: number,
  patternLength: number
): boolean {
  const first = rows[start];
  if (first === undefined) {
    return false;
  }
  for (let offset = 1; offset < patternLength; offset += 1) {
    const row = rows[start + offset];
    if (
      row === undefined ||
      row.hunk !== first.hunk ||
      row.unifiedIndex !== first.unifiedIndex + offset
    ) {
      return false;
    }
  }
  return true;
}

function findUniqueQuoteMatchInPatchRows(
  normalizedRows: readonly string[],
  rows: readonly SessionChangesPatchRow[],
  pattern: readonly string[]
): number | null {
  if (pattern.length === 0 || pattern.length > rows.length) {
    return null;
  }
  let matchStart: number | null = null;
  for (let start = 0; start <= rows.length - pattern.length; start += 1) {
    const matches = pattern.every((value, offset) => normalizedRows[start + offset] === value);
    if (matches && isContiguousQuoteMatch(rows, start, pattern.length)) {
      if (matchStart !== null) {
        return null;
      }
      matchStart = start;
    }
  }
  return matchStart;
}

function createRebasedWorktreeReviewCommentFromPatch({
  comment,
  capture,
  path,
  rows,
  savedLines,
  matchStart,
}: {
  comment: WorktreeReviewComment;
  capture: WorktreeReviewCapture;
  path: string;
  rows: readonly SessionChangesPatchRow[];
  savedLines: WorktreeReviewAnchor['quote']['lines'];
  matchStart: number;
}): WorktreeReviewComment | null {
  const matchedRows = rows.slice(matchStart, matchStart + savedLines.length);
  if (matchedRows.length !== savedLines.length) {
    return null;
  }
  const lines: WorktreeReviewAnchor['quote']['lines'] = matchedRows.map((row, index) => ({
    lineNumber: row.lineNumber,
    kind: row.kind,
    text: savedLines[index]?.text ?? '',
  }));
  const range = deriveWorktreeReviewRange(lines);
  if (range === undefined) {
    return null;
  }
  const anchor: WorktreeReviewAnchor = {
    capture: cloneWorktreeReviewCapture(capture),
    path,
    range,
    quote: { source: 'saved-patch', lines },
  };
  if (getWorktreeReviewAnchorError(anchor)) {
    return null;
  }
  return { ...comment, anchor };
}

function rebaseSessionChangesComment({
  comment,
  capture,
  path,
  rows,
  normalizedRows,
}: {
  comment: WorktreeReviewComment;
  capture: WorktreeReviewCapture;
  path: string;
  rows: readonly SessionChangesPatchRow[];
  normalizedRows: readonly string[];
}): WorktreeReviewComment | null {
  if (comment.anchor.path !== path || comment.anchor.capture.scope !== capture.scope) {
    return null;
  }
  if (!sameWorktreeReviewScope(comment.anchor.capture, capture)) {
    return null;
  }
  if (comment.anchor.capture.sourceCloudAgentSessionId !== capture.sourceCloudAgentSessionId) {
    return null;
  }
  if (sameWorktreeReviewCapture(comment.anchor.capture, capture)) {
    return null;
  }
  if (sameWorktreeReviewContent(comment.anchor.capture, capture)) {
    return {
      ...comment,
      anchor: { ...comment.anchor, capture: cloneWorktreeReviewCapture(capture) },
    };
  }
  if (rows.length === 0) {
    return null;
  }
  const savedLines = comment.anchor.quote.lines;
  const pattern = savedLines.map(line => normalizeReviewQuoteText(line.text));
  const matchStart = findUniqueQuoteMatchInPatchRows(normalizedRows, rows, pattern);
  if (matchStart === null) {
    return null;
  }
  return createRebasedWorktreeReviewCommentFromPatch({
    comment,
    capture,
    path,
    rows,
    savedLines,
    matchStart,
  });
}

/**
 * Re-anchors review comments whose quoted lines still match the updated saved
 * patch exactly once. Comments that are unchanged, belong to another file or
 * scope, or no longer match uniquely keep their original anchor.
 */
function rebaseSessionChangesCommentsFromPatch({
  comments,
  capture,
  path,
  patch,
}: {
  comments: readonly WorktreeReviewComment[];
  capture: WorktreeReviewCapture;
  path: string;
  patch: string;
}): WorktreeReviewComment[] {
  const result = [...comments];
  if (getWorktreeReviewCaptureError(capture) || !isValidWorktreeReviewPath(path)) {
    return result;
  }
  const rows = collectSessionChangesPatchRows(patch);
  const normalizedRows = rows.map(row => normalizeReviewQuoteText(row.text));
  for (let index = 0; index < comments.length; index += 1) {
    const comment = comments[index];
    if (comment !== undefined) {
      const rebased = rebaseSessionChangesComment({
        comment,
        capture,
        path,
        rows,
        normalizedRows,
      });
      if (rebased !== null) {
        result[index] = rebased;
      }
    }
  }
  return result;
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
      const rebased = rebaseSessionChangesCommentsFromPatch({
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
  quoteLine,
}: {
  capture: WorktreeReviewCapture;
  path: string;
  patch: string;
  line: SessionChangesReviewLinePosition;
  quoteLine?: SessionChangesResolvedQuoteLine;
}): { ok: true; anchor: WorktreeReviewAnchor } | { ok: false; error: string } {
  // CRLF patches are never quoted from parsed rows (the parser strips `\r`);
  // fall back to the raw patch so a caller-supplied quote cannot drift from it.
  if (quoteLine === undefined || quoteLine.patch !== patch || patch.includes('\r')) {
    const result = createWorktreeReviewAnchorFromPatch({ capture, path, patch, line });
    return result.ok ? { ok: true, anchor: result.value } : result;
  }
  const result = createWorktreeReviewAnchorFromQuoteLine({
    capture,
    path,
    line,
    quoteLine: quoteLine.line,
  });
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

/** One chat that can receive a worktree review. */
export type SessionChangesDestination = {
  sessionId: string;
  cloudAgentSessionId: string;
  title: string;
};

/** The destination chooser state the review sheet renders. */
export type SessionChangesReviewDestinationPicker = {
  selected: SessionChangesDestination | null;
  options: readonly SessionChangesDestination[];
  currentSessionId: string | undefined;
  isLoading: boolean;
  isError: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  locked: boolean;
  onSelect: (destination: SessionChangesDestination) => void;
  onRetry: () => void;
  onLoadMore: () => void;
};

type SessionChangesListedSession = Pick<
  inferRouterOutputs<MobileRouter>['cliSessionsV2']['list']['cliSessions'][number],
  | 'session_id'
  | 'title'
  | 'organization_id'
  | 'cloud_agent_worktree_id'
  | 'cloud_agent_session_id'
  | 'created_on_platform'
  | 'parent_session_id'
>;

type SessionChangesDestinationRuntime = {
  sessionId: string;
  kiloSessionId?: string;
  userId?: string;
  orgId?: string;
  mode?: string;
  model?: string;
  variant?: string;
  runtimeAgents?: readonly {
    slug: string;
    model?: string | null;
    variant?: string | null;
  }[];
};

/**
 * The web worktree review's eligibility rule for a Cloud Agent chat: a root
 * chat in the same account's organization and worktree on the Cloud Agent web
 * platform, with a control-plane Cloud Agent session id.
 */
function isEligibleSessionChangesReviewDestination(
  session: SessionChangesListedSession,
  { organizationId, worktreeId }: { organizationId: string | undefined; worktreeId: string }
): boolean {
  return (
    session.organization_id === (organizationId ?? null) &&
    session.cloud_agent_worktree_id === worktreeId &&
    isControlPlaneSessionId(session.cloud_agent_session_id ?? '') &&
    session.created_on_platform === 'cloud-agent-web' &&
    session.parent_session_id === null
  );
}

function destinationTitle(title: string | null | undefined, fallback: string): string {
  const trimmed = title?.trim();
  return trimmed === undefined || trimmed === '' ? fallback : trimmed;
}

function destinationFromListedSession(
  session: SessionChangesListedSession & { cloud_agent_session_id: string }
): SessionChangesDestination {
  return {
    sessionId: session.session_id,
    cloudAgentSessionId: session.cloud_agent_session_id,
    title: destinationTitle(session.title, session.session_id),
  };
}

/**
 * The eligible destination chats for a worktree review, with the current chat
 * first when it is eligible. The current chat stays selectable when it was not
 * on a loaded list page, so a long list never drops the reviewer's own chat.
 */
export function sessionChangesReviewDestinations({
  sessions,
  current,
  organizationId,
  worktreeId,
}: {
  sessions: readonly SessionChangesListedSession[];
  current:
    | {
        sessionId: string;
        cloudAgentSessionId: string;
        organizationId?: string | undefined;
        worktreeId?: string | null | undefined;
        title?: string | null | undefined;
        createdOnPlatform?: string | null | undefined;
      }
    | null
    | undefined;
  organizationId: string | undefined;
  worktreeId: string;
}): SessionChangesDestination[] {
  const result: SessionChangesDestination[] = [];
  const seen = new Set<string>();
  const currentListed =
    current === null || current === undefined
      ? undefined
      : sessions.find(session => session.session_id === current.sessionId);
  if (current !== null && current !== undefined) {
    let currentDestination: SessionChangesDestination | null = null;
    if (currentListed !== undefined) {
      if (
        isEligibleSessionChangesReviewDestination(currentListed, { organizationId, worktreeId })
      ) {
        currentDestination = destinationFromListedSession({
          ...currentListed,
          cloud_agent_session_id: currentListed.cloud_agent_session_id ?? '',
        });
      }
    } else if (
      current.cloudAgentSessionId.length > 0 &&
      isControlPlaneSessionId(current.cloudAgentSessionId) &&
      current.worktreeId === worktreeId &&
      (current.organizationId ?? null) === (organizationId ?? null) &&
      current.createdOnPlatform === 'cloud-agent-web'
    ) {
      currentDestination = {
        sessionId: current.sessionId,
        cloudAgentSessionId: current.cloudAgentSessionId,
        title: destinationTitle(current.title, current.sessionId),
      };
    }
    if (currentDestination !== null) {
      result.push(currentDestination);
      seen.add(currentDestination.sessionId);
    }
  }
  for (const session of sessions) {
    const cloudAgentSessionId = session.cloud_agent_session_id;
    if (
      !seen.has(session.session_id) &&
      isEligibleSessionChangesReviewDestination(session, { organizationId, worktreeId }) &&
      cloudAgentSessionId !== null
    ) {
      result.push({
        sessionId: session.session_id,
        cloudAgentSessionId,
        title: destinationTitle(session.title, session.session_id),
      });
      seen.add(session.session_id);
    }
  }
  return result;
}

/** The destination chat's own mode, model, variant and runtime agent model pin. */
export function resolveSessionChangesReviewDestinationConfiguration(
  runtime: Pick<SessionChangesDestinationRuntime, 'mode' | 'model' | 'variant' | 'runtimeAgents'>
): { ok: true; mode: string; model: string; variant: string | undefined } | { ok: false } {
  const mode = normalizeLegacyAgentMode(runtime.mode) || 'code';
  const pinned = resolvePinnedAgentModel({
    slug: mode,
    runtimeAgents: runtime.runtimeAgents,
  });
  const model = pinned.model ?? runtime.model ?? '';
  const variant = pinned.model ? pinned.variant : runtime.variant;
  const agent = runtime.runtimeAgents?.find(candidate => candidate.slug === mode);
  if (!mode || (!isBuiltinAgentMode(mode) && !agent) || !model.trim()) {
    return { ok: false };
  }
  const resolvedVariant = variant === '' ? undefined : variant;
  return { ok: true, mode, model, variant: resolvedVariant };
}

/**
 * Re-validates a review destination against the freshly listed session and its
 * fresh runtime state: same account, organization and worktree, a root Cloud
 * Agent chat whose Cloud Agent identity did not change, and an available send
 * configuration from that chat's own runtime state.
 */
export function validateSessionChangesReviewDestination({
  session,
  destination,
  runtimeRow,
  organizationId,
  userId,
  worktreeId,
}: {
  session: SessionChangesListedSession;
  destination: SessionChangesDestination;
  runtimeRow: {
    session_id: string;
    organization_id: string | null;
    cloud_agent_worktree_id: string | null;
    cloud_agent_session_id: string | null;
    created_on_platform: string;
    runtimeState: SessionChangesDestinationRuntime | null;
  };
  organizationId: string | undefined;
  userId: string | undefined;
  worktreeId: string;
}):
  | {
      ok: true;
      cloudAgentSessionId: string;
      configuration: { mode: string; model: string; variant: string | undefined };
    }
  | { ok: false; reason: 'unavailable' | 'configuration' } {
  const cloudId = session.cloud_agent_session_id;
  const runtime = runtimeRow.runtimeState;
  if (
    session.session_id !== destination.sessionId ||
    runtimeRow.session_id !== destination.sessionId ||
    !isEligibleSessionChangesReviewDestination(session, { organizationId, worktreeId }) ||
    runtimeRow.organization_id !== (organizationId ?? null) ||
    runtimeRow.cloud_agent_worktree_id !== worktreeId ||
    runtimeRow.created_on_platform !== 'cloud-agent-web' ||
    !isControlPlaneSessionId(cloudId ?? '') ||
    cloudId === null ||
    cloudId !== destination.cloudAgentSessionId ||
    runtimeRow.cloud_agent_session_id !== cloudId ||
    runtime === null ||
    runtime.sessionId !== cloudId ||
    runtime.kiloSessionId !== session.session_id ||
    (runtime.orgId ?? undefined) !== (organizationId ?? undefined) ||
    (runtime.userId !== undefined && runtime.userId !== userId)
  ) {
    return { ok: false, reason: 'unavailable' };
  }
  const configuration = resolveSessionChangesReviewDestinationConfiguration(runtime);
  if (!configuration.ok) {
    return { ok: false, reason: 'configuration' };
  }
  return {
    ok: true,
    cloudAgentSessionId: cloudId,
    configuration: {
      mode: configuration.mode,
      model: configuration.model,
      variant: configuration.variant,
    },
  };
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
