/**
 * Finds the protected regions of a markdown value — fenced and indented code
 * blocks, code spans, and HTML comments — as `MaskRange`s, and declares the
 * element tree node types. `markdown-html-tree` builds the element tree and
 * `markdown-html-convert` turns the elements it can express in markdown into
 * markdown and copies every other byte verbatim.
 */

import {
  ATX_HEADING_SOURCE,
  BLANK_LINE_END_SOURCE,
  BLANK_LINE_SOURCE,
  BLOCK_INDENT_SOURCE,
  FENCE_CLOSE_SOURCE,
  INDENTED_CODE_SOURCE,
  matchFenceOpen,
  SETEXT_UNDERLINE_SOURCE,
  THEMATIC_BREAK_SOURCE,
} from './markdown-html-block-syntax';

/**
 * A protected source range `[start, end)`. `block` marks fenced or indented
 * code; `unclosed` marks a code span with no closing run yet, which runs to the
 * end of the value.
 */
export type MaskRange = { start: number; end: number; block?: true; unclosed?: true };

type HtmlText = { kind: 'text'; start: number; end: number };

export type HtmlElement = {
  kind: 'element';
  name: string;
  attributes: Map<string, string>;
  /** Offset of `<` in the open tag. */
  start: number;
  /** Offset just past the open tag. */
  contentStart: number;
  /** Offset of the close tag, or of the point the element was closed implicitly. */
  contentEnd: number;
  /** Offset just past the close tag (equal to `contentEnd` without one). */
  end: number;
  children: HtmlNode[];
  /** Closed by a tag that skipped over it (`<b><i>x</b>`): its markup is not trustworthy. */
  malformed: boolean;
  /** Holds a fenced or indented code block, which markdown cannot nest in its output. */
  containsBlockCode: boolean;
};

export type HtmlNode = HtmlElement | HtmlText;

const FENCE_CLOSE = new RegExp(`^${FENCE_CLOSE_SOURCE}`);
const INDENTED_CODE = new RegExp(`^${INDENTED_CODE_SOURCE}`);
const BLANK_LINE = new RegExp(`^${BLANK_LINE_SOURCE}`);
/** An ATX heading or a thematic break: a line that ends any paragraph. */
const HEADING_OR_BREAK = new RegExp(
  `^${BLOCK_INDENT_SOURCE}(?:${ATX_HEADING_SOURCE}|${THEMATIC_BREAK_SOURCE})`
);
/** A setext underline: a run of one character, which ends only a paragraph above it. */
const SETEXT_UNDERLINE = new RegExp(`^${BLOCK_INDENT_SOURCE}${SETEXT_UNDERLINE_SOURCE}`);

/** The indent width of leading spaces and tabs, a tab advancing to the next multiple of four. */
function indentWidth(indent: string): number {
  let width = 0;
  for (const char of indent) {
    width = char === '\t' ? width + 4 - (width % 4) : width + 1;
  }
  return width;
}

function blockCodeRanges(value: string): MaskRange[] {
  const ranges: MaskRange[] = [];
  let fence: { marker: string; start: number; indent: number } | null = null;
  // Whether an indented line here starts code: after a blank line, a closed
  // fence, a heading, a thematic break, or a setext underline. Inside a
  // paragraph it continues the paragraph instead.
  let codeCanStart = true;
  let inIndented = false;
  let inParagraph = false;
  let lineStart = 0;
  while (lineStart <= value.length) {
    const newline = value.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? value.length : newline;
    const line = value.slice(lineStart, lineEnd);
    const blank = BLANK_LINE.test(line);
    if (fence) {
      const close = FENCE_CLOSE.exec(line);
      const marker = close?.[2];
      // A closing fence may sit at most three columns deeper than its opener
      // (the opener's indent is the list item's content column inside a list);
      // deeper, it is fence content.
      if (
        marker?.startsWith(fence.marker[0] ?? '') &&
        marker.length >= fence.marker.length &&
        indentWidth(close?.[1] ?? '') <= fence.indent + 3
      ) {
        ranges.push({ start: fence.start, end: lineEnd, block: true });
        fence = null;
        codeCanStart = true;
      }
    } else {
      const open = matchFenceOpen(line);
      let paragraphLine = false;
      if (open) {
        fence = { marker: open.marker, start: lineStart, indent: indentWidth(open.indent) };
        inIndented = false;
      } else if (!blank && (codeCanStart || inIndented) && INDENTED_CODE.test(line)) {
        ranges.push({ start: lineStart, end: lineEnd, block: true });
        inIndented = true;
      } else if (!blank) {
        inIndented = false;
        paragraphLine = true;
      }
      const endsParagraph: boolean =
        HEADING_OR_BREAK.test(line) || (inParagraph && SETEXT_UNDERLINE.test(line));
      codeCanStart = blank || endsParagraph;
      inParagraph = paragraphLine && !endsParagraph;
    }
    if (newline === -1) {
      break;
    }
    lineStart = newline + 1;
  }
  if (fence) {
    // An unclosed fence runs to the end of the value, as it does in markdown.
    ranges.push({ start: fence.start, end: value.length, block: true });
  }
  return ranges;
}

const PARAGRAPH_BREAK = new RegExp(`\\n${BLANK_LINE_END_SOURCE}`, 'g');

/** The start of every blank-line separator in `value`, in order. */
function paragraphBreaks(value: string): number[] {
  const breaks: number[] = [];
  for (const match of value.matchAll(PARAGRAPH_BREAK)) {
    breaks.push(match.index);
  }
  return breaks;
}

/**
 * Maximum span probes per scan. The remaining range uses `unclosed`: the tree
 * reader copies it verbatim outside an element and scans it as text inside one,
 * allowing the element's closing tag to parse as markup.
 */
const MAX_CODE_SPANS = 4096;

type BacktickRunIndex = {
  limit: number;
  /** Backtick run starts in the inline run, keyed by run length. */
  positions: Map<number, number[]>;
  /** Per-length cursor into `positions`; both only move forward. */
  cursors: Map<number, number>;
  /** Offset the index has scanned up to, or null before the first lookup. */
  scannedTo: number | null;
};

/**
 * The code span opening at `start`, a run of backticks: it closes at the next
 * run of the same length in its inline run, the part of the value before
 * `limit`. An unclosed one in the last inline run is still streaming, so it runs
 * to the end; elsewhere it is literal text.
 *
 * Runs are indexed by length as the inline run is scanned forward, so later
 * openers resolve their closing run from the index instead of rescanning it.
 */
function codeSpanAt(value: string, start: number, index: BacktickRunIndex) {
  const { limit } = index;
  let length = 0;
  while (value[start + length] === '`') {
    length += 1;
  }
  const searchFrom = start + length;
  let scannedTo = index.scannedTo;
  if (scannedTo === null) {
    scannedTo = searchFrom;
    index.scannedTo = scannedTo;
  }
  let positions = index.positions.get(length);
  if (!positions) {
    positions = [];
    index.positions.set(length, positions);
  }
  let cursor = index.cursors.get(length) ?? 0;
  while (cursor < positions.length && (positions[cursor] ?? 0) < searchFrom) {
    cursor += 1;
  }
  let found = positions[cursor];
  while (found === undefined && scannedTo < limit) {
    const at = value.indexOf('`', scannedTo);
    if (at === -1 || at >= limit) {
      index.scannedTo = limit;
      break;
    }
    let end = at + 1;
    while (value[end] === '`') {
      end += 1;
    }
    const run = end - at;
    let bucket = index.positions.get(run);
    if (!bucket) {
      bucket = [];
      index.positions.set(run, bucket);
    }
    bucket.push(at);
    scannedTo = end;
    index.scannedTo = end;
    if (run === length && at >= searchFrom) {
      cursor = bucket.length - 1;
      found = at;
    }
  }
  if (found === undefined) {
    index.cursors.set(length, positions.length);
    const range: MaskRange | null =
      limit === value.length ? { start, end: value.length, unclosed: true } : null;
    return { range, length };
  }
  index.cursors.set(length, cursor);
  return { range: { start, end: found + length }, length };
}

/**
 * Every range of `value` the converter must copy verbatim, sorted by start.
 * An unclosed code span in the last inline run extends to the end: a streamed
 * message that has not closed its span yet must not convert HTML inside it.
 */
export function scanMarkdownCode(value: string): MaskRange[] {
  const blocks = blockCodeRanges(value);
  const ranges: MaskRange[] = [];
  let breaks: number[] | null = null;
  let blockIndex = 0;
  let breakIndex = 0;
  let spans = 0;
  let index = 0;
  let backtickIndex: BacktickRunIndex | null = null;
  while (index < value.length) {
    const block = blocks[blockIndex];
    const char = value[index];
    if (block && index >= block.start) {
      ranges.push(block);
      index = Math.max(index, block.end);
      blockIndex += 1;
    } else if (char === '\\') {
      index += 2;
    } else if (char === '<' && value.startsWith('<!--', index)) {
      const close = value.indexOf('-->', index + 4);
      const end = close === -1 ? value.length : close + 3;
      ranges.push({ start: index, end });
      index = end;
      while ((blocks[blockIndex]?.start ?? Infinity) < index) {
        blockIndex += 1;
      }
    } else if (char === '`') {
      if (spans === MAX_CODE_SPANS) {
        // Preserve the tree reader's unclosed-range handling for the remainder.
        ranges.push({ start: index, end: value.length, unclosed: true });
        break;
      }
      spans += 1;
      // Paragraph breaks are only consulted while resolving code spans, so the
      // index is built on the first span and reused for the rest of the scan.
      breaks ??= paragraphBreaks(value);
      // The span closes within its inline run: the first blank line at or after
      // it, or the next code block, whichever comes first. Both cursors only
      // move forward, so the whole scan walks each of them once.
      while (breakIndex < breaks.length && (breaks[breakIndex] ?? 0) < index) {
        breakIndex += 1;
      }
      const limit = Math.min(breaks[breakIndex] ?? value.length, block?.start ?? value.length);
      if (!backtickIndex || backtickIndex.limit !== limit) {
        backtickIndex = {
          limit,
          positions: new Map(),
          cursors: new Map(),
          scannedTo: null,
        };
      }
      const span = codeSpanAt(value, index, backtickIndex);
      if (span.range) {
        ranges.push(span.range);
      }
      index = span.range?.end ?? index + span.length;
    } else {
      index += 1;
    }
  }
  return ranges;
}
