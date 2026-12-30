/**
 * The Android markdown renderer resolves each paragraph's direction from its
 * first strong character and draws a list item's marker and indent on that
 * paragraph's leading edge. A list style carries no alignment of its own, so a
 * reply in the interface's script aligns to the start edge while its bullets
 * stay on the left. Naming the start edge inside each item's own text moves the
 * marker, the indent and the wrapped lines to the same edge as the heading and
 * every other paragraph of the turn.
 *
 * The mark is a right-to-left mark (U+200F), a strong character with no width,
 * so it names the interface start edge for the paragraph without drawing or
 * speaking anything. The item's own words then sit inside a first-strong
 * isolate, which keeps them in their own direction: a run of Latin words still
 * ends its sentence with the full stop at the end, and Arabic or Hebrew words
 * still read right to left. The mark stays outside the isolate because the bidi
 * algorithm skips text inside an isolate while it resolves the paragraph's
 * direction.
 */
const RIGHT_TO_LEFT_MARK = '\u200F';

/** Opens the isolate that lets the item's own text keep its own direction. */
const FIRST_STRONG_ISOLATE = '\u2068';

/** Closes that isolate at the end of the item's own text. */
const POP_DIRECTIONAL_ISOLATE = '\u2069';

/**
 * Up to three spaces and one or more blockquote markers in front of a line's
 * content. At least one marker is required: without it the pattern would also
 * eat the indentation of an unquoted line, and a fence indented deeper than a
 * closer allows would end the block it is code inside.
 */
const BLOCKQUOTE = /^[ \t]{0,3}(?:>[ \t]?)+/;

/** A fence opener: up to three spaces, then three or more marks and an info string. */
const FENCE_OPEN = /^[ \t]{0,3}(`{3,}|~{3,})/;

/** A fence closer: the same shape with nothing after the marks. */
const FENCE_CLOSE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/;

/**
 * A list item and the text before its content: any indentation, any blockquote
 * markers, the bullet or number, its space, and a task-list checkbox when the
 * item opens with one. Indented code is excluded before this runs. The checkbox
 * stays first, so the renderer still reads the item as a task.
 */
const LIST_ITEM = /^([ \t]*(?:>[ \t]?)*)([-*+]|\d{1,9}[.)])([ \t]+)(\[[ xX]\][ \t]+)?/;

/**
 * Any line-start list marker in the document, used as the zero-allocation fast
 * path: a document without one has nothing for the rewriter to change.
 */
const LIST_MARKER = /(?:^|\n)[ \t]*(?:>[ \t]?)*(?:[-*+]|\d{1,9}[.)])[ \t]/;

/** The start of a line that could still become a list marker once extended. */
const MARKER_PREFIX = /^[ \t]*(?:>[ \t]?)*(?:[-*+]|\d{1,9}(?:[.)])?)?$/;

/** Four spaces or a tab after a blank line opens an indented code block. */
const INDENTED_CODE = /^([ \t]{4}|[ \t]*\t)/;

/**
 * A thematic break: three or more of one bullet character, spaced or not. Its
 * first three characters match a list item, so it must be recognized before the
 * marker, or the mark turns the rule into a bullet.
 */
const THEMATIC_BREAK = /^[ \t]{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;

type Fence = { readonly mark: string; readonly length: number };

/** The fence that closes `open`, or `null` for any other line. */
function closingFence(open: Fence, content: string): Fence | null {
  const found = FENCE_CLOSE.exec(content);
  const run = found?.[1];
  if (run === undefined) {
    return null;
  }
  return run.startsWith(open.mark) ? { mark: open.mark, length: run.length } : null;
}

/**
 * The item with the start edge named and its text opened as an isolate, or
 * `null` for a line that is not an item with content. The closer is set by the
 * caller, at the end of the item's text.
 */
function withStartEdge(line: string): string | null {
  if (THEMATIC_BREAK.test(line.replace(BLOCKQUOTE, ''))) {
    return null;
  }
  const item = LIST_ITEM.exec(line);
  if (item === null) {
    return null;
  }
  const prefix = item[0];
  const content = line.slice(prefix.length);
  // A marker on its own line opens nothing to align.
  if (content.trim() === '') {
    return null;
  }
  return `${prefix}${RIGHT_TO_LEFT_MARK}${FIRST_STRONG_ISOLATE}${content}`;
}

/**
 * Whether `line` carries text that belongs to the item above it: not blank, not
 * a blockquote, fence or rule, and not another item's marker.
 */
function continuesItem(line: string): boolean {
  if (line.trim() === '') {
    return false;
  }
  if (BLOCKQUOTE.test(line) || FENCE_OPEN.test(line) || THEMATIC_BREAK.test(line)) {
    return false;
  }
  return LIST_ITEM.exec(line) === null;
}

/** Completed lines grouped per chunk, bounding the copy on each append. */
const CHUNK_LINES = 16;

/**
 * One chunk of completed lines, each followed by its newline, in an immutable
 * chain. Appending a line creates a node that shares the previous chain.
 */
type RtlChunk = {
  readonly text: string;
  readonly lines: number;
  readonly previous: RtlChunk | null;
};

/**
 * The streaming line scanner's state. `chunks` holds every line before the
 * last, each followed by a newline, and `last` is the last line so far (or
 * `null` before any line). Keeping the last line separate means closing a
 * pending isolate or appending a new line never copies the whole document.
 */
type RtlScannerState = {
  chunks: RtlChunk | null;
  last: string | null;
  open: Fence | null;
  indentedCode: boolean;
  afterBlankLine: boolean;
  pending: boolean;
};

/**
 * The prefix state `rtlListItemsIncremental` reuses on a streaming append.
 * `stableLength` is the offset just past the last newline in `raw`; the final
 * partial line is rescanned so an append can still finish or change it.
 */
export type MarkdownRtlSnapshot = {
  raw: string;
  hasListMarker: boolean;
  stableLength: number;
  lineCandidate: string | null;
  state: RtlScannerState | null;
};

type MarkdownRtlIncrementalResult = {
  markdown: string;
  output: string;
  snapshot: MarkdownRtlSnapshot;
};

function emptyRtlState(): RtlScannerState {
  return {
    chunks: null,
    last: null,
    open: null,
    indentedCode: false,
    afterBlankLine: true,
    pending: false,
  };
}

function cloneRtlState(state: RtlScannerState): RtlScannerState {
  return {
    chunks: state.chunks,
    last: state.last,
    open: state.open === null ? null : { mark: state.open.mark, length: state.open.length },
    indentedCode: state.indentedCode,
    afterBlankLine: state.afterBlankLine,
    pending: state.pending,
  };
}

function pushRtlLine(state: RtlScannerState, line: string): void {
  if (state.last === null) {
    state.last = line;
    return;
  }
  const piece = `${state.last}\n`;
  const chunk = state.chunks;
  state.chunks =
    chunk !== null && chunk.lines < CHUNK_LINES
      ? { text: `${chunk.text}${piece}`, lines: chunk.lines + 1, previous: chunk.previous }
      : { text: piece, lines: 1, previous: chunk };
  state.last = line;
}

function closeRtlIsolate(state: RtlScannerState): void {
  if (!state.pending) {
    return;
  }
  if (state.last !== null) {
    // A CRLF line keeps its `\r`; the closer belongs before the line ending.
    state.last = state.last.endsWith('\r')
      ? `${state.last.slice(0, -1)}${POP_DIRECTIONAL_ISOLATE}\r`
      : `${state.last}${POP_DIRECTIONAL_ISOLATE}`;
  }
  state.pending = false;
}

/** Adds one source line, mirroring the full-document scanner. */
function emitRtlLine(state: RtlScannerState, rawLine: string): void {
  // Classify the line without a CRLF `\r`, but keep the original ending in the
  // output so CRLF documents round-trip byte for byte.
  const hasCarriageReturn = rawLine.endsWith('\r');
  const line = hasCarriageReturn ? rawLine.slice(0, -1) : rawLine;
  if (state.pending) {
    if (continuesItem(line)) {
      state.afterBlankLine = false;
      state.pending = true;
      pushRtlLine(state, rawLine);
      return;
    }
    closeRtlIsolate(state);
  }
  const content = line.replace(BLOCKQUOTE, '');
  if (state.open !== null) {
    const close = closingFence(state.open, content);
    if (close !== null && close.length >= state.open.length) {
      state.open = null;
    }
    state.afterBlankLine = false;
    pushRtlLine(state, rawLine);
    return;
  }
  if (state.indentedCode) {
    if (line.trim() === '' || INDENTED_CODE.test(line)) {
      pushRtlLine(state, rawLine);
      return;
    }
    state.indentedCode = false;
  }
  const fence = FENCE_OPEN.exec(content)?.[1];
  if (fence !== undefined) {
    state.open = { mark: fence, length: fence.length };
    state.afterBlankLine = false;
    pushRtlLine(state, rawLine);
    return;
  }
  if (state.afterBlankLine && INDENTED_CODE.test(line)) {
    state.indentedCode = true;
    state.afterBlankLine = false;
    pushRtlLine(state, rawLine);
    return;
  }
  state.afterBlankLine = line.trim() === '';
  const rewritten = withStartEdge(line);
  if (rewritten === null) {
    pushRtlLine(state, rawLine);
    return;
  }
  state.pending = true;
  pushRtlLine(state, `${rewritten}${hasCarriageReturn ? '\r' : ''}`);
}

function joinedRtlState(state: RtlScannerState): string {
  if (state.last === null) {
    return '';
  }
  const parts: string[] = [state.last];
  for (let chunk = state.chunks; chunk !== null; chunk = chunk.previous) {
    parts.push(chunk.text);
  }
  parts.reverse();
  return parts.join('');
}

function scanRtlFrom(markdown: string, initial: RtlScannerState, from: number) {
  const state = cloneRtlState(initial);
  let cursor = from;

  while (cursor <= markdown.length) {
    const newline = markdown.indexOf('\n', cursor);
    if (newline === -1) {
      break;
    }
    emitRtlLine(state, markdown.slice(cursor, newline));
    cursor = newline + 1;
  }

  const outputState = cloneRtlState(state);
  emitRtlLine(outputState, markdown.slice(cursor));
  closeRtlIsolate(outputState);
  return { markdown: joinedRtlState(outputState), state, stableLength: cursor };
}

/**
 * The same markdown with the interface start edge named inside every list item
 * and the item's own text isolated so it keeps its own direction. The closer
 * sits at the end of the item's text, across its lazy continuation lines.
 * Fenced and indented code keep their text exactly: a list-shaped line there is
 * code, not a list.
 */
export function rtlListItems(markdown: string): string {
  // A document without a list marker has nothing to rewrite; skipping the line
  // split keeps the common prose case allocation-free.
  if (!LIST_MARKER.test(markdown)) {
    return markdown;
  }
  return scanRtlFrom(markdown, emptyRtlState(), 0).markdown;
}

function lineCandidateFor(markdown: string): string | null {
  const lineStart = markdown.lastIndexOf('\n') + 1;
  const line = markdown.slice(lineStart);
  return MARKER_PREFIX.test(line) ? line : null;
}

function noMarkerSnapshot(markdown: string): MarkdownRtlSnapshot {
  return {
    raw: markdown,
    hasListMarker: false,
    stableLength: markdown.length,
    lineCandidate: lineCandidateFor(markdown),
    state: null,
  };
}

/**
 * Whether the appended text contains a line-start list marker. A marker can
 * also finish across the append boundary, so the previous trailing line
 * candidate is carried into the first appended line.
 */
function appendedHasListMarker(candidate: string | null, appended: string) {
  let current = candidate;
  let found = false;
  const parts = appended.split('\n');
  for (const [index, part] of parts.entries()) {
    const terminated = index < parts.length - 1;
    if (current !== null) {
      const line = `${current}${part}`;
      if (LIST_MARKER.test(`\n${line}`)) {
        found = true;
        break;
      }
      current = MARKER_PREFIX.test(line) ? line : null;
    }
    if (terminated) {
      // A complete line with no marker: the next line starts from scratch.
      current = '';
    }
  }
  return { found, trailing: found ? null : current };
}

/**
 * The streaming form of `rtlListItems`. When `markdown` extends the previous
 * snapshot's value, only lines from the previous newline boundary are scanned
 * and the scanner state is reused; otherwise the value is parsed from scratch.
 * Output is byte-for-byte identical to `rtlListItems(markdown)`.
 */
export function rtlListItemsIncremental(
  markdown: string,
  previous?: MarkdownRtlSnapshot
): MarkdownRtlIncrementalResult {
  const canAppend =
    previous !== undefined &&
    markdown.length >= previous.raw.length &&
    markdown.startsWith(previous.raw);

  if (canAppend && !previous.hasListMarker) {
    const appended = markdown.slice(previous.raw.length);
    const scanned = appendedHasListMarker(previous.lineCandidate, appended);
    if (!scanned.found) {
      return {
        markdown,
        output: markdown,
        snapshot: {
          raw: markdown,
          hasListMarker: false,
          stableLength: markdown.length,
          lineCandidate: scanned.trailing,
          state: null,
        },
      };
    }
    const parsed = scanRtlFrom(markdown, emptyRtlState(), 0);
    return {
      markdown: parsed.markdown,
      output: parsed.markdown,
      snapshot: {
        raw: markdown,
        hasListMarker: true,
        stableLength: parsed.stableLength,
        lineCandidate: null,
        state: parsed.state,
      },
    };
  }

  if (canAppend && previous.hasListMarker && previous.state !== null) {
    const parsed = scanRtlFrom(markdown, previous.state, previous.stableLength);
    return {
      markdown: parsed.markdown,
      output: parsed.markdown,
      snapshot: {
        raw: markdown,
        hasListMarker: true,
        stableLength: parsed.stableLength,
        lineCandidate: null,
        state: parsed.state,
      },
    };
  }

  if (!LIST_MARKER.test(markdown)) {
    const snapshot = noMarkerSnapshot(markdown);
    return { markdown, output: markdown, snapshot };
  }

  const parsed = scanRtlFrom(markdown, emptyRtlState(), 0);
  return {
    markdown: parsed.markdown,
    output: parsed.markdown,
    snapshot: {
      raw: markdown,
      hasListMarker: true,
      stableLength: parsed.stableLength,
      lineCandidate: null,
      state: parsed.state,
    },
  };
}
