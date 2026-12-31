// CommonMark block-line syntax shared by the markdown HTML parser, block
// converter, and root `<br>` analyzer so paragraph escaping and break analysis
// agree on what starts or ends a block.

const AFTER_MARKER = '(?=[ \\t]|\\r?\\n|$)';
const BLANK_LINE = '[ \\t]*(?:\\n|$)';
const ATX_HEADING = `#{1,6}${AFTER_MARKER}`;
const BULLET_MARKER = `[-+*]${AFTER_MARKER}`;
const ORDERED_LIST = `\\d{1,9}[.)]${AFTER_MARKER}`;

/** Ordered list marker at the start of a line, capturing its delimiter. */
export const ORDERED_MARKER = new RegExp(`^(\\d{1,9})([.)])${AFTER_MARKER}`);

/** A line whose leading text would start a markdown block and must be escaped. */
export const LINE_START_MARKER = new RegExp(
  `^(?:${ATX_HEADING}|${BULLET_MARKER}|>|[=-]+[ \\t]*$|\`{3,}|~{3,}|(?:[*_][ \\t]*){3,}$)`
);

/** Blank line following a newline: spaces or tabs to the next newline or end. */
export const BLANK_LINE_AFTER_NEWLINE = new RegExp(BLANK_LINE, 'y');

/** A line a root `<br>` cannot continue without changing its block. */
export const BREAK_BLOCKED_LINE = new RegExp(
  `(?: {4}|\\t|[^\\S\\n]*(?:${ATX_HEADING}|>|${BULLET_MARKER}|${ORDERED_LIST}))`,
  'y'
);

/** A line that ends the paragraph before it when it follows a `<br>`. */
export const PARAGRAPH_ENDING_LINE = new RegExp(
  `(?:${BLANK_LINE}| {0,3}(?:${ATX_HEADING}|>|${BULLET_MARKER}|${ORDERED_LIST}|` +
    '`{3}|~{3}|<|[=-]+[ \\t]*(?:\\n|$)|(?:[*_][ \\t]*){3,}(?:\\n|$)))',
  'y'
);
