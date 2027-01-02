import {
  MAX_WORKTREE_REVIEW_COMMENTS,
  MAX_WORKTREE_REVIEW_COMMENT_LENGTH,
  MAX_WORKTREE_REVIEW_PROMPT_LENGTH,
  MAX_WORKTREE_REVIEW_QUOTE_BYTES,
  MAX_WORKTREE_REVIEW_SELECTION_LINES,
  WORKTREE_REVIEW_PROMPT_INTRO,
  addWorktreeReviewComment,
  deriveWorktreeReviewRange,
  getWorktreeReviewAnchorError,
  getWorktreeReviewCaptureError,
  getWorktreeReviewCommentsError,
  removeWorktreeReviewComment,
  serializeWorktreeReview,
  sameWorktreeReviewCapture,
  sameWorktreeReviewScope,
  updateWorktreeReviewComment,
  isValidWorktreeReviewPath,
  parseWorktreeReviewMessage,
  type ParsedWorktreeReview,
  type WorktreeReviewAnchor,
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
  type WorktreeReviewContextStatus,
  type WorktreeReviewPayloadComment,
  type WorktreeReviewRange,
  type WorktreeReviewResult,
} from '@kilocode/app-shared/worktree-review';
import type {
  WorktreeChangesSnapshot,
  WorktreeFileRecord,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import type { FileDiffMetadata, SelectedLineRange } from '@pierre/diffs';
import { iterateOverDiff } from '../../../node_modules/@pierre/diffs/dist/utils/iterateOverDiff.js';

export {
  MAX_WORKTREE_REVIEW_COMMENTS,
  MAX_WORKTREE_REVIEW_COMMENT_LENGTH,
  MAX_WORKTREE_REVIEW_PROMPT_LENGTH,
  MAX_WORKTREE_REVIEW_QUOTE_BYTES,
  MAX_WORKTREE_REVIEW_SELECTION_LINES,
  WORKTREE_REVIEW_PROMPT_INTRO,
  addWorktreeReviewComment,
  deriveWorktreeReviewRange,
  getWorktreeReviewAnchorError,
  getWorktreeReviewCommentsError,
  removeWorktreeReviewComment,
  serializeWorktreeReview,
  sameWorktreeReviewCapture,
  sameWorktreeReviewScope,
  updateWorktreeReviewComment,
  parseWorktreeReviewMessage,
  type ParsedWorktreeReview,
  type WorktreeReviewAnchor,
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
  type WorktreeReviewContextStatus,
  type WorktreeReviewPayloadComment,
  type WorktreeReviewRange,
  type WorktreeReviewResult,
};

export function createWorktreeReviewCapture({
  scope,
  sourceCloudAgentSessionId,
  snapshot,
  file,
}: {
  scope: Pick<WorktreeReviewCapture, 'userId' | 'organizationId' | 'workspaceScope'>;
  sourceCloudAgentSessionId: string;
  snapshot: Pick<WorktreeChangesSnapshot, 'revision' | 'capturedAt' | 'comparison'>;
  file?: { revision: number; scope?: WorktreeReviewCapture['scope'] };
}): WorktreeReviewCapture {
  return {
    ...scope,
    sourceCloudAgentSessionId,
    revision: file?.revision ?? snapshot.revision,
    ...(file ? { scope: file.scope } : {}),
    capturedAt: snapshot.capturedAt,
    comparison: snapshot.comparison,
  };
}

type UnifiedRow = {
  lineNumber: number;
  kind: 'addition' | 'deletion' | 'context';
  text: string;
  unifiedIndex: number;
  deletionLineNumber?: number;
  additionLineNumber?: number;
};

export type WorktreeReviewFreshness = 'current' | 'stale' | 'unknown';

export function getSelectionError(selection: SelectedLineRange): string | undefined {
  if (
    (selection.side !== 'deletions' && selection.side !== 'additions') ||
    (selection.endSide !== undefined &&
      selection.endSide !== 'deletions' &&
      selection.endSide !== 'additions')
  ) {
    return 'Select lines on one explicit side of the diff.';
  }
  if (
    !Number.isSafeInteger(selection.start) ||
    !Number.isSafeInteger(selection.end) ||
    selection.start <= 0 ||
    selection.end <= 0
  ) {
    return 'Select a valid line range on one side of the diff.';
  }
  return undefined;
}

function getDiffLineText(lines: string[], lineIndex: number): string {
  if (!Number.isSafeInteger(lineIndex) || lineIndex < 0) {
    throw new Error('Invalid diff line index');
  }
  const text = lines[lineIndex];
  if (text === undefined) throw new Error('Missing diff line text');
  return text;
}

type DerivedDiff = {
  rows: UnifiedRow[];
  normalizedRows: string[];
  normalizedIndex?: NormalizedRowIndex;
};

const derivedDiffCache = new WeakMap<FileDiffMetadata, DerivedDiff>();

function getDerivedDiff(diff: FileDiffMetadata): DerivedDiff {
  const cached = derivedDiffCache.get(diff);
  if (cached) return cached;
  const rows = collectUnifiedRows(diff);
  const derived: DerivedDiff = {
    rows,
    normalizedRows: new Array<string>(rows.length),
  };
  derivedDiffCache.set(diff, derived);
  return derived;
}

function getNormalizedRowText(derived: DerivedDiff, rowIndex: number): string {
  const cached = derived.normalizedRows[rowIndex];
  if (cached !== undefined) return cached;
  const normalized = normalizeReviewQuoteText(derived.rows[rowIndex]?.text ?? '');
  derived.normalizedRows[rowIndex] = normalized;
  return normalized;
}

function getNormalizedRowIndex(derived: DerivedDiff): NormalizedRowIndex {
  if (derived.normalizedIndex) return derived.normalizedIndex;
  const normalizedIndex: NormalizedRowIndex = new Map();
  for (let index = 0; index < derived.rows.length; index += 1) {
    const normalized = getNormalizedRowText(derived, index);
    const positions = normalizedIndex.get(normalized);
    if (positions) {
      positions.push(index);
    } else {
      normalizedIndex.set(normalized, [index]);
    }
  }
  derived.normalizedIndex = normalizedIndex;
  return normalizedIndex;
}

function collectUnifiedRows(diff: FileDiffMetadata): UnifiedRow[] {
  const rows: UnifiedRow[] = [];
  iterateOverDiff({
    diff,
    diffStyle: 'unified',
    expandedHunks: true,
    callback(row) {
      if (row.type === 'change') {
        if (row.deletionLine) {
          rows.push({
            lineNumber: row.deletionLine.lineNumber,
            kind: 'deletion',
            text: getDiffLineText(diff.deletionLines, row.deletionLine.lineIndex),
            unifiedIndex: row.deletionLine.unifiedLineIndex,
            deletionLineNumber: row.deletionLine.lineNumber,
          });
        }
        if (row.additionLine) {
          rows.push({
            lineNumber: row.additionLine.lineNumber,
            kind: 'addition',
            text: getDiffLineText(diff.additionLines, row.additionLine.lineIndex),
            unifiedIndex: row.additionLine.unifiedLineIndex,
            additionLineNumber: row.additionLine.lineNumber,
          });
        }
        return false;
      }
      rows.push({
        lineNumber: row.additionLine.lineNumber,
        kind: 'context',
        text: getDiffLineText(diff.additionLines, row.additionLine.lineIndex),
        unifiedIndex: row.additionLine.unifiedLineIndex,
        deletionLineNumber: row.deletionLine.lineNumber,
        additionLineNumber: row.additionLine.lineNumber,
      });
      return false;
    },
  });
  return rows;
}

function unifiedRowsAreAdjacent(rows: readonly UnifiedRow[]): boolean {
  return rows.every((row, index) => {
    if (!Number.isSafeInteger(row.unifiedIndex)) return false;
    const previous = rows[index - 1];
    return (
      previous === undefined ||
      (Number.isSafeInteger(previous.unifiedIndex) &&
        row.unifiedIndex === previous.unifiedIndex + 1)
    );
  });
}

function quoteSourceForDiff(diff: FileDiffMetadata): WorktreeReviewAnchor['quote']['source'] {
  return diff.isPartial || diff.type === 'new' || diff.type === 'deleted'
    ? 'saved-patch'
    : 'validated-expanded-diff';
}

function fileDiffError(
  capture: WorktreeReviewCapture,
  file: WorktreeFileRecord,
  diff: FileDiffMetadata
): string | undefined {
  if (
    file.revision !== capture.revision ||
    file.scope !== capture.scope ||
    diff.name !== file.path ||
    diff.prevName !== undefined ||
    !isValidWorktreeReviewPath(file.path)
  ) {
    return 'The saved file does not match this review capture.';
  }
  if (
    file.diff.status !== 'available' ||
    (file.content.status === 'unavailable' && file.content.reason === 'binary') ||
    !['change', 'new', 'deleted'].includes(diff.type) ||
    diff.hunks.length === 0
  ) {
    return 'This saved file has no reviewable diff lines.';
  }
  return undefined;
}

function sliceCoversLossyEOF(
  rows: readonly UnifiedRow[],
  file: WorktreeFileRecord,
  diff: FileDiffMetadata
): boolean {
  if (file.diff.status !== 'available') return false;
  const patch = file.diff.patch;
  const checkSide = (
    side: 'deletions' | 'additions',
    pattern: RegExp,
    hasLine: (row: UnifiedRow) => boolean,
    getLine: (hunk: FileDiffMetadata['hunks'][number]) => number
  ): boolean => {
    if (!pattern.test(patch) || !rows.some(hasLine)) return false;
    const eofHunk = diff.hunks.findLast(hunk =>
      side === 'deletions' ? hunk.deletionCount > 0 : hunk.additionCount > 0
    );
    const eofLine = eofHunk === undefined ? undefined : getLine(eofHunk);
    if (
      eofLine === undefined ||
      !Number.isSafeInteger(eofLine) ||
      eofLine <= 0 ||
      rows.some(row =>
        side === 'deletions'
          ? row.deletionLineNumber === eofLine
          : row.additionLineNumber === eofLine
      )
    ) {
      return true;
    }
    return false;
  };
  return (
    checkSide(
      'deletions',
      /\n[- ][^\n]*\r\n\\ No newline at end of file\n/,
      row => row.kind === 'deletion',
      hunk => hunk.deletionStart + hunk.deletionCount - 1
    ) ||
    checkSide(
      'additions',
      /\n[+ ][^\n]*\r\n\\ No newline at end of file\n/,
      row => row.kind !== 'deletion',
      hunk => hunk.additionStart + hunk.additionCount - 1
    )
  );
}

function cloneAnchor(anchor: WorktreeReviewAnchor): WorktreeReviewAnchor {
  return {
    capture: { ...anchor.capture, comparison: { ...anchor.capture.comparison } },
    path: anchor.path,
    range: { ...anchor.range },
    quote: { source: anchor.quote.source, lines: anchor.quote.lines.map(line => ({ ...line })) },
  };
}

export function createWorktreeReviewAnchor({
  capture,
  file,
  diff,
  selection,
}: {
  capture: WorktreeReviewCapture;
  file: WorktreeFileRecord;
  diff: FileDiffMetadata;
  selection: SelectedLineRange;
}): WorktreeReviewResult<WorktreeReviewAnchor> {
  const error = getWorktreeReviewCaptureError(capture) ?? getSelectionError(selection);
  if (error) return { ok: false, error };
  const fileError = fileDiffError(capture, file, diff);
  if (fileError) return { ok: false, error: fileError };
  let rows: UnifiedRow[];
  try {
    rows = getDerivedDiff(diff).rows;
  } catch {
    return { ok: false, error: 'The selected lines cannot be read from this saved diff.' };
  }
  const startIndex = rows.findIndex(
    row =>
      (selection.side === 'deletions' ? row.deletionLineNumber : row.additionLineNumber) ===
      selection.start
  );
  const endSide = selection.endSide ?? selection.side;
  const endIndex = rows.findIndex(
    row =>
      (endSide === 'deletions' ? row.deletionLineNumber : row.additionLineNumber) === selection.end
  );
  if (startIndex < 0 || endIndex < 0) {
    return {
      ok: false,
      error: 'The selected lines are not fully available in this saved diff.',
    };
  }
  const selectedRows = rows.slice(
    Math.min(startIndex, endIndex),
    Math.max(startIndex, endIndex) + 1
  );
  if (!unifiedRowsAreAdjacent(selectedRows)) {
    return {
      ok: false,
      error: 'The selected lines are not fully available in this saved diff.',
    };
  }
  if (sliceCoversLossyEOF(selectedRows, file, diff)) {
    return {
      ok: false,
      error: 'The selected lines cannot be quoted exactly from this saved diff.',
    };
  }
  const lines: WorktreeReviewAnchor['quote']['lines'] = selectedRows.map(row => ({
    lineNumber: row.lineNumber,
    kind: row.kind,
    text: row.text,
  }));
  const range = deriveWorktreeReviewRange(lines);
  if (!range) {
    return { ok: false, error: 'The selected lines are not fully available in this saved diff.' };
  }
  const anchor: WorktreeReviewAnchor = {
    capture,
    path: file.path,
    range,
    quote: {
      source: quoteSourceForDiff(diff),
      lines,
    },
  };
  const anchorError = getWorktreeReviewAnchorError(anchor);
  return anchorError ? { ok: false, error: anchorError } : { ok: true, value: cloneAnchor(anchor) };
}

export function getWorktreeReviewFreshness(
  review: WorktreeReviewComment | WorktreeReviewCapture,
  currentCapture: WorktreeReviewCapture | null
): WorktreeReviewFreshness {
  const capture = 'anchor' in review ? review.anchor.capture : review;
  if (
    !currentCapture ||
    !sameWorktreeReviewScope(capture, currentCapture) ||
    capture.sourceCloudAgentSessionId !== currentCapture.sourceCloudAgentSessionId
  ) {
    return 'unknown';
  }
  return sameWorktreeReviewCapture(capture, currentCapture) ? 'current' : 'stale';
}

function normalizeReviewQuoteText(text: string): string {
  return text.replace(/\s+/g, '');
}

function buildQuotePrefix(pattern: readonly string[]): number[] {
  const prefix = new Array<number>(pattern.length).fill(0);
  let matched = 0;
  for (let index = 1; index < pattern.length; index += 1) {
    while (matched > 0 && pattern[matched] !== pattern[index]) {
      matched = prefix[matched - 1] ?? 0;
    }
    if (pattern[matched] === pattern[index]) matched += 1;
    prefix[index] = matched;
  }
  return prefix;
}

function findUniqueQuoteMatchKmp(
  rowCount: number,
  savedNormalized: readonly string[],
  getRowText: (rowIndex: number) => string
): number | null {
  const patternLength = savedNormalized.length;
  if (patternLength === 0) return null;
  const prefix = buildQuotePrefix(savedNormalized);
  let matched = 0;
  let matchStart: number | null = null;
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    const text = getRowText(rowIndex);
    while (matched > 0 && savedNormalized[matched] !== text) {
      matched = prefix[matched - 1] ?? 0;
    }
    if (savedNormalized[matched] === text) matched += 1;
    if (matched === patternLength) {
      if (matchStart !== null) return null;
      matchStart = rowIndex - patternLength + 1;
      matched = prefix[matched - 1] ?? 0;
    }
  }
  return matchStart;
}

type NormalizedRowIndex = Map<string, number[]>;

function findUniqueQuoteMatchIndexed(
  normalizedRows: readonly string[],
  normalizedIndex: NormalizedRowIndex,
  savedNormalized: readonly string[]
): number | null {
  const patternLength = savedNormalized.length;
  if (patternLength === 0 || patternLength > normalizedRows.length) return null;
  let bestPositions: readonly number[] | null = null;
  let bestSavedIndex = -1;
  for (let index = 0; index < patternLength; index += 1) {
    const positions = normalizedIndex.get(savedNormalized[index] ?? '');
    if (!positions || positions.length === 0) return null;
    if (bestPositions === null || positions.length < bestPositions.length) {
      bestPositions = positions;
      bestSavedIndex = index;
    }
  }
  if (bestPositions === null) return null;
  if (bestPositions.length * patternLength > normalizedRows.length + patternLength) {
    return findUniqueQuoteMatchKmp(
      normalizedRows.length,
      savedNormalized,
      rowIndex => normalizedRows[rowIndex] ?? ''
    );
  }
  let matchStart: number | null = null;
  const lastStart = normalizedRows.length - patternLength;
  for (const position of bestPositions) {
    const start = position - bestSavedIndex;
    if (start < 0 || start > lastStart) continue;
    let matches = true;
    for (let offset = 0; offset < patternLength; offset += 1) {
      if (normalizedRows[start + offset] !== savedNormalized[offset]) {
        matches = false;
        break;
      }
    }
    if (!matches) continue;
    if (matchStart !== null) return null;
    matchStart = start;
  }
  return matchStart;
}

function createRebasedReviewComment(
  comment: WorktreeReviewComment,
  capture: WorktreeReviewCapture,
  file: WorktreeFileRecord,
  diff: FileDiffMetadata,
  rows: readonly UnifiedRow[],
  savedLines: WorktreeReviewAnchor['quote']['lines'],
  matchStart: number
): WorktreeReviewComment | null {
  const matchedRows = rows.slice(matchStart, matchStart + savedLines.length);
  if (!unifiedRowsAreAdjacent(matchedRows)) return null;
  const lines: WorktreeReviewAnchor['quote']['lines'] = matchedRows.map((row, index) => ({
    lineNumber: row.lineNumber,
    kind: row.kind,
    // Keep the captured text so rebase cannot reintroduce renderer lossiness.
    text: savedLines[index]?.text ?? '',
  }));
  const range = deriveWorktreeReviewRange(lines);
  if (!range) return null;
  const anchor: WorktreeReviewAnchor = {
    capture,
    path: file.path,
    range,
    quote: { source: quoteSourceForDiff(diff), lines },
  };
  if (getWorktreeReviewAnchorError(anchor)) return null;
  return { ...comment, anchor: cloneAnchor(anchor) };
}

export function rebaseWorktreeReviewComment(
  comment: WorktreeReviewComment,
  capture: WorktreeReviewCapture,
  file: WorktreeFileRecord,
  diff: FileDiffMetadata
): WorktreeReviewComment | null {
  if (comment.anchor.path !== file.path || comment.anchor.capture.scope !== capture.scope)
    return comment;
  if (sameWorktreeReviewCapture(comment.anchor.capture, capture)) return comment;
  if (getWorktreeReviewCaptureError(capture)) return null;
  const fileError = fileDiffError(capture, file, diff);
  if (fileError) return null;
  let derived: DerivedDiff;
  try {
    derived = getDerivedDiff(diff);
  } catch {
    return null;
  }
  const rows = derived.rows;
  const savedLines = comment.anchor.quote.lines;
  const savedNormalized = savedLines.map(line => normalizeReviewQuoteText(line?.text ?? ''));
  const matchStart = findUniqueQuoteMatchKmp(rows.length, savedNormalized, rowIndex =>
    getNormalizedRowText(derived, rowIndex)
  );
  if (matchStart === null) return null;
  return createRebasedReviewComment(comment, capture, file, diff, rows, savedLines, matchStart);
}

export function rebaseWorktreeReviewCommentsForFile(
  comments: readonly WorktreeReviewComment[],
  capture: WorktreeReviewCapture,
  file: WorktreeFileRecord,
  diff: FileDiffMetadata | null
): WorktreeReviewComment[] {
  if (!diff) return [...comments];
  const candidates: Array<{ index: number; comment: WorktreeReviewComment }> = [];
  for (let index = 0; index < comments.length; index += 1) {
    const comment = comments[index];
    if (!comment) continue;
    if (comment.anchor.path !== file.path || comment.anchor.capture.scope !== capture.scope)
      continue;
    if (comment.anchor.capture.sourceCloudAgentSessionId !== capture.sourceCloudAgentSessionId)
      continue;
    if (sameWorktreeReviewCapture(comment.anchor.capture, capture)) continue;
    candidates.push({ index, comment });
  }
  if (candidates.length === 0) return [...comments];
  if (getWorktreeReviewCaptureError(capture)) return [...comments];
  if (fileDiffError(capture, file, diff)) return [...comments];
  let derived: DerivedDiff;
  try {
    derived = getDerivedDiff(diff);
  } catch {
    return [...comments];
  }
  const rows = derived.rows;
  const normalizedRows = derived.normalizedRows;
  const normalizedIndex = getNormalizedRowIndex(derived);
  const result = [...comments];
  for (const { index, comment } of candidates) {
    const savedLines = comment.anchor.quote.lines;
    const savedNormalized = savedLines.map(line => normalizeReviewQuoteText(line?.text ?? ''));
    const matchStart = findUniqueQuoteMatchIndexed(
      normalizedRows,
      normalizedIndex,
      savedNormalized
    );
    if (matchStart === null) continue;
    const rebased = createRebasedReviewComment(
      comment,
      capture,
      file,
      diff,
      rows,
      savedLines,
      matchStart
    );
    if (rebased) result[index] = rebased;
  }
  return result;
}
