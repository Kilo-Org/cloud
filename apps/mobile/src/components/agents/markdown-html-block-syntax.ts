/**
 * CommonMark block-line syntax shared by the markdown HTML scanner, tree
 * reader, block converter, and inline-break converter. The sources end at a
 * line boundary (newline, optional carriage return before it, or end of
 * value) so the same fragment works in an anchored regex over one line and a
 * sticky regex over the whole value.
 */

/** The end of a line without consuming it: optional CR, then newline or end of value. */
export const LINE_END_SOURCE = '\\r?(?:\\n|$)';

/** Up to three spaces of block indentation. */
export const BLOCK_INDENT_SOURCE = ' {0,3}';

/** An ATX heading marker: one to six hashes followed by space, tab, or EOL. */
export const ATX_HEADING_SOURCE = `#{1,6}(?=[ \\t]|${LINE_END_SOURCE})`;

/** A blockquote marker. */
export const BLOCKQUOTE_SOURCE = '>';

/** A bullet list marker followed by space, tab, or EOL. */
export const BULLET_LIST_MARKER_SOURCE = `[-+*](?=[ \\t]|${LINE_END_SOURCE})`;

/** An ordered list marker followed by space, tab, or EOL; captures number and delimiter. */
export const ORDERED_LIST_MARKER_SOURCE = `(\\d{1,9})([.)])(?=[ \\t]|${LINE_END_SOURCE})`;

/** A setext underline: a non-mixed run of `=` or `-` ending the line. */
export const SETEXT_UNDERLINE_SOURCE = `(?:=+|-+)(?=[ \\t]*${LINE_END_SOURCE})`;

/** A thematic break: three or more of the same character ending the line. */
export const THEMATIC_BREAK_SOURCE = `(?:(?:\\*[ \\t]*){3,}|(?:-[ \\t]*){3,}|(?:_[ \\t]*){3,})(?=[ \\t]*${LINE_END_SOURCE})`;

/** An opening fence marker and info string; backtick info strings cannot hold a backtick. */
export const FENCE_OPENER_SOURCE = `(?:(\`{3,})([^\`\\n\\r]*)(?=${LINE_END_SOURCE})|(~{3,})([^\\n\\r]*)(?=${LINE_END_SOURCE}))`;

/** An opening fence with optional blockquote prefixes; captures indent, marker, and info. */
export const FENCE_OPEN_SOURCE = `(?:[ \\t]*>)*([ \\t]*)${FENCE_OPENER_SOURCE}`;

/** A closing fence with optional blockquote prefixes; captures indent and marker. */
export const FENCE_CLOSE_SOURCE = `(?:[ \\t]*>)*([ \\t]*)(\`{3,}|~{3,})(?=[ \\t]*${LINE_END_SOURCE})`;

/** Indented code: four columns of leading whitespace. */
export const INDENTED_CODE_SOURCE = '(?: {4}|\\t| {1,3}\\t)';

/** A blank line or trailing whitespace to the end of the current line. */
export const BLANK_LINE_SOURCE = '[ \\t]*\\r?$';

/** A blank line end, consuming the newline when present. */
export const BLANK_LINE_END_SOURCE = `[ \\t]*${LINE_END_SOURCE}`;

const FENCE_OPEN = new RegExp(`^${FENCE_OPEN_SOURCE}`);

export type FenceOpen = { indent: string; marker: string };

/** Parses an opening fence line, applying the backtick info-string rule. */
export function matchFenceOpen(line: string): FenceOpen | null {
  const match = FENCE_OPEN.exec(line);
  const marker = match?.[2] ?? match?.[4];
  if (marker === undefined) {
    return null;
  }
  return { indent: match?.[1] ?? '', marker };
}
