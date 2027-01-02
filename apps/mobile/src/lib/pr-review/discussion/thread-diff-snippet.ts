// Pure selector for the quoted diff snippet shown above comments in an
// expanded LINE-anchored discussion thread.
//
// GitHub's GraphQL has `diffHunk` on the anchor review comment (not the
// thread). The backend DTO lifts it to thread-level `diffHunk`. This
// helper scans that string with the same unified-diff grammar the Files
// tab's `parsePatch` uses, flattens hunk body lines (no `@@` header — the
// thread header already names file + lines), and caps the rendered set so
// multi-line anchors don't blow card height. The cap keeps the TAIL of the
// hunk (GitHub's diffHunk ends at the anchored line, so the comment's line
// always renders). Outdated threads need no special casing: their
// `diffHunk` IS the original hunk.
//
// Scanning avoids splitting the hunk and allocates no per-line objects or
// substrings until the final tail is materialized, so a dense diff within
// the response size budget cannot exhaust memory.

import { languageForPath } from '@/lib/pr-review/diff/highlight';
import {
  type DiffLineType,
  HUNK_HEADER_RE,
  NO_NEWLINE_MARKER,
  type ParsedDiffLine,
} from '@/lib/pr-review/diff/parse-patch';
import { type ReviewThread } from '@/lib/pr-review/discussion/review-discussion-types';

/** Max body lines rendered in a thread's quoted snippet. */
export const THREAD_SNIPPET_MAX_LINES = 30;

export type ThreadDiffSnippetInput = Pick<ReviewThread, 'diffHunk' | 'subjectType' | 'path'>;

export type ThreadDiffSnippet = {
  readonly lines: readonly ParsedDiffLine[];
  /** Uncapped count of parsed body lines (may exceed `lines.length`). */
  readonly totalLineCount: number;
  readonly language: string | null;
};

type LineSlot = {
  type: DiffLineType;
  oldLine: number;
  newLine: number;
  textStart: number;
  textEnd: number;
  noNewlineAtEndOfFile: boolean;
};

const DIFF_GIT_PREFIX = 'diff --git ';
const RENAME_FROM_PREFIX = 'rename from ';
const RENAME_TO_PREFIX = 'rename to ';
const NO_NEWLINE_MARKER_LENGTH = NO_NEWLINE_MARKER.length;

function materializeLine(hunk: string, slot: LineSlot): ParsedDiffLine {
  const text = hunk.slice(slot.textStart, slot.textEnd);
  if (slot.type === 'context') {
    return {
      type: 'context',
      oldLine: slot.oldLine,
      newLine: slot.newLine,
      text,
      noNewlineAtEndOfFile: slot.noNewlineAtEndOfFile,
    };
  }
  if (slot.type === 'add') {
    return {
      type: 'add',
      newLine: slot.newLine,
      text,
      noNewlineAtEndOfFile: slot.noNewlineAtEndOfFile,
    };
  }
  return {
    type: 'del',
    oldLine: slot.oldLine,
    text,
    noNewlineAtEndOfFile: slot.noNewlineAtEndOfFile,
  };
}

/**
 * Select the quoted diff snippet for a review thread, or `null` when
 * there is nothing to show (file-level subject, missing/empty hunk, or
 * unparseable / empty body after parse).
 */
export function selectThreadDiffSnippet(thread: ThreadDiffSnippetInput): ThreadDiffSnippet | null {
  if (thread.subjectType === 'FILE') {
    return null;
  }
  const hunk = thread.diffHunk;
  if (hunk == null || hunk === '') {
    return null;
  }

  const slots: LineSlot[] = [];
  for (let i = 0; i < THREAD_SNIPPET_MAX_LINES; i += 1) {
    slots.push({
      type: 'context',
      oldLine: 0,
      newLine: 0,
      textStart: 0,
      textEnd: 0,
      noNewlineAtEndOfFile: false,
    });
  }

  let writeIndex = 0;
  let totalLineCount = 0;
  let activeHunk = false;
  let abort = false;
  let oldLineNo = 0;
  let newLineNo = 0;
  let lastSlotIndex = -1;

  const emitLine = (type: DiffLineType, textStart: number, textEnd: number): void => {
    const slot = slots[writeIndex];
    if (!slot) {
      return;
    }
    slot.type = type;
    slot.oldLine = oldLineNo;
    slot.newLine = newLineNo;
    slot.textStart = textStart;
    slot.textEnd = textEnd;
    slot.noNewlineAtEndOfFile = false;
    lastSlotIndex = writeIndex;
    writeIndex = (writeIndex + 1) % THREAD_SNIPPET_MAX_LINES;
    totalLineCount += 1;
    if (type === 'context') {
      oldLineNo += 1;
      newLineNo += 1;
    } else if (type === 'add') {
      newLineNo += 1;
    } else {
      oldLineNo += 1;
    }
  };

  const length = hunk.length;
  let pos = 0;
  while (pos <= length && !abort) {
    const newlineIndex = hunk.indexOf('\n', pos);
    let lineEnd = newlineIndex === -1 ? length : newlineIndex;
    if (newlineIndex !== -1 && lineEnd > pos && hunk.codePointAt(lineEnd - 1) === 13) {
      lineEnd -= 1;
    }
    const lineLength = lineEnd - pos;

    if (lineLength >= DIFF_GIT_PREFIX.length && hunk.startsWith(DIFF_GIT_PREFIX, pos)) {
      activeHunk = false;
    } else if (
      lineLength >= RENAME_FROM_PREFIX.length &&
      hunk.startsWith(RENAME_FROM_PREFIX, pos)
    ) {
      // Rename metadata does not affect body lines.
    } else if (lineLength >= RENAME_TO_PREFIX.length && hunk.startsWith(RENAME_TO_PREFIX, pos)) {
      // Rename metadata does not affect body lines.
    } else if (
      lineLength >= 2 &&
      hunk.codePointAt(pos) === 64 &&
      hunk.codePointAt(pos + 1) === 64
    ) {
      const line = hunk.slice(pos, lineEnd);
      const match = HUNK_HEADER_RE.exec(line);
      if (!match) {
        // Unparseable hunk header — bail out of the rest of this
        // patch, preserving lines parsed from earlier valid hunks.
        activeHunk = false;
        abort = true;
      } else {
        activeHunk = true;
        oldLineNo = Number(match[1]);
        newLineNo = Number(match[3]);
        lastSlotIndex = -1;
      }
    } else if (activeHunk) {
      if (lineLength === NO_NEWLINE_MARKER_LENGTH && hunk.startsWith(NO_NEWLINE_MARKER, pos)) {
        const previous = lastSlotIndex >= 0 ? slots[lastSlotIndex] : undefined;
        if (previous) {
          previous.noNewlineAtEndOfFile = true;
        }
      } else if (lineLength > 0) {
        const marker = hunk.codePointAt(pos);
        if (marker === 32) {
          emitLine('context', pos + 1, lineEnd);
        } else if (marker === 43) {
          emitLine('add', pos + 1, lineEnd);
        } else if (marker === 45) {
          emitLine('del', pos + 1, lineEnd);
        }
      }
    }

    if (newlineIndex === -1) {
      break;
    }
    pos = newlineIndex + 1;
  }

  if (totalLineCount === 0) {
    return null;
  }

  const count = Math.min(totalLineCount, THREAD_SNIPPET_MAX_LINES);
  const startIndex = totalLineCount > THREAD_SNIPPET_MAX_LINES ? writeIndex : 0;
  const lines: ParsedDiffLine[] = [];
  for (let i = 0; i < count; i += 1) {
    const slot = slots[(startIndex + i) % THREAD_SNIPPET_MAX_LINES];
    if (slot) {
      lines.push(materializeLine(hunk, slot));
    }
  }

  return {
    lines,
    totalLineCount,
    language: languageForPath(thread.path),
  };
}
