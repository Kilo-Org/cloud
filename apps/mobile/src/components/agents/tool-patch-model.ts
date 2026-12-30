/* eslint-disable max-lines -- keeps the shared apply-patch grammar, caps, and bounded cursor parser in one module. */
// Pure model that converts an `apply_patch` (or `patch`) tool input into
// per-file diff rows for the patch preview.
//
// The envelope grammar mirrors the CLI binary's parser exactly:
// - Lines split on `\n`. `*** Begin Patch` / `*** End Patch` match after
//   `.trim()`; both must exist, Begin before End. Lines outside the markers
//   are ignored.
// - `*** Add File: <path>` — following lines must each start with `+`;
//   content ends at the next line starting with `***`.
// - `*** Delete File: <path>` — no body.
// - `*** Update File: <path>` — optional following `*** Move to: <path>` line
//   (the move path must be non-empty), then one or more `@@` chunks. Chunk
//   body lines: ` ` = context, `-` = removed, `+` = added. `*** End of File`
//   ends the chunk; the next line must start `@@` or `***`. Any other line
//   fails the parse.
// - A file op with an invalid line, or an update with zero chunks, fails the
//   whole parse.
//
// CRLF input is normalized per line while scanning so content lines never
// carry a stray `\r` (the binary itself does not normalize; the plan
// requires CRLF patches to parse cleanly).
//
// No line numbers exist in the envelope; context/del/add rows are numbered
// with per-file old/new counters starting at 1. `@@` context text and
// `*** Move to:` are ignored for display.
//
// Caps are applied DURING parsing, not after, so a very large valid patch
// never allocates unbounded rows: the full envelope is always scanned and
// every line validated (a grammar violation anywhere, including past the
// caps, fails the parse), but rows are only allocated up to what survives —
// at most `PATCH_FILE_CAP` files are retained, each file's rows are bounded
// by `PATCH_FILE_LINE_CAP`, and `PATCH_TOTAL_LINE_CAP` is an exact overall
// bound (a file crossing the remaining budget is partially retained, later
// files are validated then dropped). A delete file contributes 0 lines but
// counts toward the file cap. An add file with zero content lines is valid.
//
// `truncated` is true only when a row or file was actually dropped or
// sliced: a model whose retained lines end exactly at the total cap with no
// drop stays untruncated.
//
// Any grammar violation, zero parsed files, or an update with zero chunks
// returns null so the caller falls back to the generic body. The patch label
// uses `listPatchFilePaths`, a cheap header scan, instead of this parser.

import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import {
  readApplyPatchEnvelopeMarker,
  readApplyPatchFileHeader,
  readApplyPatchMoveHeader,
  readApplyPatchPaths,
} from '@kilocode/session-ingest-contracts';

import { type ParsedDiffLine } from '@/lib/pr-review/diff/parse-patch';
import { languageForPath } from '@/lib/pr-review/diff/highlight';

import { toolInputFields } from './tool-input-fields';

const PATCH_FILE_CAP = 50;
const PATCH_FILE_LINE_CAP = 500;
const PATCH_TOTAL_LINE_CAP = 2000;

/** First-character → row type for a chunk body line. */
// oxlint-disable-next-line anti-slop/no-known-value-widening -- looked up by an arbitrary character from patch text, not a closed key set
const CHUNK_LINE_TYPE: Record<string, ParsedDiffLine['type']> = {
  ' ': 'context',
  '-': 'del',
  '+': 'add',
};

export type ToolPatchFile = {
  path: string;
  operation: 'add' | 'update' | 'delete';
  lines: readonly ParsedDiffLine[];
  /** File-extension language for syntax highlighting. null = plain text. */
  language: string | null;
};

export type ToolPatchModel = { files: ToolPatchFile[]; truncated: boolean };

/**
 * Rows (file headers plus diff lines) `ToolPatchPreview` mounts in its first
 * commit. A patch can retain up to `PATCH_TOTAL_LINE_CAP` rows across 50 files,
 * and every `DiffLine` mounts native views and highlights its line on mount, so
 * opening a large preview mounts only a screen-sized front first and appends
 * the rest in bounded batches (see `ToolPatchPreview`).
 */
export const PATCH_FIRST_PAINT_ROWS = 60;

/** Rows appended per bounded batch after the first paint. */
export const PATCH_MOUNT_BATCH_ROWS = 60;

/** One file section visible at the current mounted-row budget. */
export type ToolPatchVisibleFile = {
  file: ToolPatchFile;
  fileIndex: number;
  lines: readonly ParsedDiffLine[];
};

/** Total mount rows: one header per file plus every retained diff line. */
export function countPatchRows(files: readonly ToolPatchFile[]): number {
  let total = 0;
  for (const file of files) {
    total += 1 + file.lines.length;
  }
  return total;
}

/** The mount count after one more bounded batch, never past `totalRows`. */
export function nextPatchRowMountCount(mountedRows: number, totalRows: number): number {
  return Math.min(mountedRows + PATCH_MOUNT_BATCH_ROWS, totalRows);
}

/**
 * Slice the model's files to the rows visible at `rowLimit`, preserving file
 * and line order. A file's header takes one row and up to the remaining rows of
 * its lines follow; later files are omitted until the budget grows. A file that
 * fits wholly keeps its original `lines` array so its memoized section (and the
 * memoized `DiffLine`s below it) keep their identities across batches.
 */
export function slicePatchFiles(
  files: readonly ToolPatchFile[],
  rowLimit: number
): ToolPatchVisibleFile[] {
  let remaining = Math.max(rowLimit, 0);
  const visible: ToolPatchVisibleFile[] = [];
  for (let fileIndex = 0; fileIndex < files.length && remaining > 0; fileIndex += 1) {
    const file = files[fileIndex];
    if (!file) {
      break;
    }
    remaining -= 1;
    const lines = file.lines;
    if (lines.length <= remaining) {
      visible.push({ file, fileIndex, lines });
      remaining -= lines.length;
    } else {
      visible.push({
        file,
        fileIndex,
        lines: remaining > 0 ? lines.slice(0, remaining) : [],
      });
      remaining = 0;
    }
  }
  return visible;
}

/**
 * Header scan for the transcript row label. Requires the Begin/End envelope
 * (else `[]`), then lists every `*** <Op> File:` path inside the envelope in
 * order; headers outside the envelope are ignored. This is a label authority
 * only — it never parses chunk grammar, so a patch with recognizable headers
 * and a corrupt chunk still names its files.
 */
export function listPatchFilePaths(patchText: string): string[] {
  return readApplyPatchPaths(patchText, {
    requireEnvelope: true,
    includeMoveTo: false,
    unique: false,
  });
}

/**
 * Convert an `apply_patch` or `patch` tool part into a diff model.
 * Returns null when the tool is neither patch name, `patchText` is absent or
 * empty, the patch does not parse, or the patch carries no files.
 */
export function buildToolPatchModel(part: ToolPart): ToolPatchModel | null {
  if (part.tool !== 'patch' && part.tool !== 'apply_patch') {
    return null;
  }
  const patchText = toolInputFields(part).patchText ?? '';
  if (!patchText) {
    return null;
  }

  const model = parsePatchText(patchText);
  if (!model || model.files.length === 0) {
    return null;
  }

  return model;
}

type PatchLineCursor = {
  readonly text: string;
  start: number;
  end: number;
  next: number;
};

function hasPatchLine(cursor: PatchLineCursor): boolean {
  return cursor.start <= cursor.text.length;
}

function loadPatchLine(cursor: PatchLineCursor, pos: number): void {
  const { text } = cursor;
  cursor.start = pos;
  if (pos > text.length) {
    cursor.end = pos;
    cursor.next = pos;
    return;
  }
  const newlineIndex = text.indexOf('\n', pos);
  const rawEnd = newlineIndex === -1 ? text.length : newlineIndex;
  cursor.end =
    newlineIndex !== -1 && rawEnd > pos && text.codePointAt(rawEnd - 1) === 13
      ? rawEnd - 1
      : rawEnd;
  cursor.next = newlineIndex === -1 ? text.length + 1 : newlineIndex + 1;
}

function createPatchLineCursor(text: string): PatchLineCursor {
  const cursor: PatchLineCursor = { text, start: 0, end: 0, next: 0 };
  loadPatchLine(cursor, 0);
  return cursor;
}

function advancePatchLine(cursor: PatchLineCursor): void {
  loadPatchLine(cursor, cursor.next);
}

function patchLineStartsWith(cursor: PatchLineCursor, prefix: string): boolean {
  return (
    hasPatchLine(cursor) &&
    cursor.end - cursor.start >= prefix.length &&
    cursor.text.startsWith(prefix, cursor.start)
  );
}

function patchLineEquals(cursor: PatchLineCursor, value: string): boolean {
  return (
    hasPatchLine(cursor) &&
    cursor.end - cursor.start === value.length &&
    cursor.text.startsWith(value, cursor.start)
  );
}

function patchLineText(cursor: PatchLineCursor): string {
  return cursor.text.slice(cursor.start, cursor.end);
}

/** JavaScript `String.prototype.trim` whitespace code units, in decimal. */
function isTrimWhitespaceCode(code: number): boolean {
  return (
    code === 32 ||
    (code >= 9 && code <= 13) ||
    code === 160 ||
    code === 5760 ||
    (code >= 8192 && code <= 8202) ||
    code === 8232 ||
    code === 8233 ||
    code === 8239 ||
    code === 8287 ||
    code === 12288 ||
    code === 65279
  );
}

function readEnvelopeMarkerAtLine(
  text: string,
  start: number,
  end: number
): 'begin' | 'end' | null {
  let trimmedStart = start;
  while (trimmedStart < end && isTrimWhitespaceCode(text.codePointAt(trimmedStart) ?? 0)) {
    trimmedStart += 1;
  }
  let trimmedEnd = end;
  while (trimmedEnd > trimmedStart && isTrimWhitespaceCode(text.codePointAt(trimmedEnd - 1) ?? 0)) {
    trimmedEnd -= 1;
  }
  const trimmedLength = trimmedEnd - trimmedStart;
  if (trimmedLength !== 13 && trimmedLength !== 15) {
    return null;
  }
  return readApplyPatchEnvelopeMarker(text.slice(trimmedStart, trimmedEnd));
}

function findPatchEnvelopeLines(text: string): { beginNext: number; endStart: number } | null {
  const cursor = createPatchLineCursor(text);
  let beginStart = -1;
  let beginNext = -1;
  let endStart = -1;
  while (hasPatchLine(cursor) && (beginStart === -1 || endStart === -1)) {
    const marker = readEnvelopeMarkerAtLine(text, cursor.start, cursor.end);
    if (marker === 'begin' && beginStart === -1) {
      beginStart = cursor.start;
      beginNext = cursor.next;
    } else if (marker === 'end' && endStart === -1) {
      endStart = cursor.start;
    }
    advancePatchLine(cursor);
  }
  return beginStart !== -1 && endStart > beginStart ? { beginNext, endStart } : null;
}

/**
 * Parse the full envelope into the capped preview model. The parser mirrors
 * the binary's file-op loop and chunk state machine, scanning the raw text
 * with a bounded line cursor that excludes a `\r` immediately before `\n`.
 * Every line is scanned and validated regardless of the caps, but row objects
 * and their content strings are allocated only up to what the caps retain: at
 * most `PATCH_TOTAL_LINE_CAP` rows survive across all retained files, with at
 * most `PATCH_FILE_LINE_CAP` held in flight for the file being parsed, so a
 * huge valid patch cannot grow the row set unboundedly. Returns null on any
 * grammar violation.
 */
function parsePatchText(patchText: string): ToolPatchModel | null {
  const envelope = findPatchEnvelopeLines(patchText);
  if (!envelope) {
    return null;
  }
  const { beginNext, endStart } = envelope;
  const cursor = createPatchLineCursor(patchText);
  loadPatchLine(cursor, beginNext);
  const files: ToolPatchFile[] = [];
  let truncated = false;
  let totalLines = 0;

  while (hasPatchLine(cursor) && cursor.start < endStart) {
    if (!patchLineStartsWith(cursor, '*** ')) {
      return null;
    }
    const header = readApplyPatchFileHeader(patchLineText(cursor));
    if (!header) {
      return null;
    }
    const { operation, path } = header;
    advancePatchLine(cursor);
    const maxRows = retentionCap(files.length, totalLines);
    if (maxRows === 0) {
      truncated = true;
    }

    if (operation === 'add') {
      const rows: ParsedDiffLine[] = [];
      while (hasPatchLine(cursor) && !patchLineStartsWith(cursor, '***')) {
        if (!patchLineStartsWith(cursor, '+')) {
          return null;
        }
        if (rows.length < maxRows) {
          rows.push({
            type: 'add',
            newLine: rows.length + 1,
            text: cursor.text.slice(cursor.start + 1, cursor.end),
            noNewlineAtEndOfFile: false,
          });
        } else {
          truncated = true;
        }
        advancePatchLine(cursor);
      }
      retainFile(files, maxRows, { path, operation, lines: rows });
      totalLines += rows.length;
    } else if (operation === 'delete') {
      retainFile(files, maxRows, { path, operation, lines: [] });
    } else {
      let movePath: string | null = null;
      if (patchLineStartsWith(cursor, '*** Move to:')) {
        movePath = readApplyPatchMoveHeader(patchLineText(cursor));
      }
      if (movePath !== null) {
        if (!movePath) {
          return null;
        }
        advancePatchLine(cursor);
      }
      const parsed = parseUpdateChunks(cursor, maxRows);
      if (!parsed || parsed.chunks === 0) {
        return null;
      }
      if (parsed.dropped) {
        truncated = true;
      }
      retainFile(files, maxRows, { path, operation, lines: parsed.lines });
      totalLines += parsed.lines.length;
    }
  }

  return { files, truncated };
}

/**
 * How many rows the next file may retain. 0 means the file is past a cap:
 * its body is still validated, but the file is dropped from the model.
 */
function retentionCap(fileCount: number, totalLines: number): number {
  if (fileCount >= PATCH_FILE_CAP) {
    return 0;
  }
  const remaining = PATCH_TOTAL_LINE_CAP - totalLines;
  if (remaining <= 0) {
    return 0;
  }
  return Math.min(PATCH_FILE_LINE_CAP, remaining);
}

/** Append the file when it survived the caps (`maxRows > 0`). */
function retainFile(
  files: ToolPatchFile[],
  maxRows: number,
  file: { path: string; operation: ToolPatchFile['operation']; lines: readonly ParsedDiffLine[] }
): void {
  if (maxRows <= 0) {
    return;
  }
  files.push({
    path: file.path,
    operation: file.operation,
    lines: file.lines,
    language: languageForPath(file.path),
  });
}

/**
 * Parse every `@@` chunk of an update file into numbered diff rows, retaining
 * at most `maxRows` of them. Returns null on a grammar violation. The chunk
 * state machine mirrors the binary's `_ch`: `*** End of File` ends the chunk,
 * `***` ends the op, `@@` starts the next chunk, ` `/`-`/`+` are content, and
 * anything else fails. Rows past `maxRows` are counted but not allocated
 * (`dropped` reports the overflow so the caller can flag truncation).
 */
function parseUpdateChunks(
  cursor: PatchLineCursor,
  maxRows: number
): { lines: ParsedDiffLine[]; chunks: number; dropped: boolean } | null {
  const rows: ParsedDiffLine[] = [];
  let chunks = 0;
  let oldLineNo = 1;
  let newLineNo = 1;
  let dropped = false;

  while (hasPatchLine(cursor) && !patchLineStartsWith(cursor, '***')) {
    if (!patchLineStartsWith(cursor, '@@')) {
      return null;
    }
    chunks += 1;
    advancePatchLine(cursor);
    while (hasPatchLine(cursor) && !patchLineStartsWith(cursor, '@@')) {
      if (patchLineEquals(cursor, '*** End of File')) {
        advancePatchLine(cursor);
        break;
      }
      if (patchLineStartsWith(cursor, '***')) {
        break;
      }
      const firstChar = cursor.end > cursor.start ? cursor.text.charAt(cursor.start) : '';
      const type = CHUNK_LINE_TYPE[firstChar];
      if (!type) {
        return null;
      }
      if (rows.length < maxRows) {
        const row: ParsedDiffLine = {
          type,
          text: cursor.text.slice(cursor.start + 1, cursor.end),
          noNewlineAtEndOfFile: false,
        };
        if (type === 'context') {
          row.oldLine = oldLineNo;
          row.newLine = newLineNo;
        } else if (type === 'del') {
          row.oldLine = oldLineNo;
        } else {
          row.newLine = newLineNo;
        }
        rows.push(row);
      } else {
        dropped = true;
      }
      if (type === 'context') {
        oldLineNo += 1;
        newLineNo += 1;
      } else if (type === 'del') {
        oldLineNo += 1;
      } else {
        newLineNo += 1;
      }
      advancePatchLine(cursor);
    }
  }

  return { lines: rows, chunks, dropped };
}
