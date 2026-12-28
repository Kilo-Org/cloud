import { characterEntities } from 'character-entities';

import { type HtmlElement, type HtmlNode, type MaskRange } from './markdown-html-scan';
import { toScriptText } from './markdown-html-script';
import { classifyMarkdownImageUri } from './markdown-image-src';

/** The source a conversion reads: the markdown value and its code ranges. */
export type ConvertContext = { value: string; masks: readonly MaskRange[] };

/**
 * Where inline content lands: whether a `<br>` may become a line break, whether
 * it is already inside link text, the output characters around it, which
 * decide whether markdown reads a `**` there as emphasis (undefined: an edge),
 * and how many elements the walk has entered, so nesting past the bound keeps
 * its HTML form instead of recursing (only element enters increment it).
 */
export type InlineOptions = {
  allowBreak: boolean;
  inLink: boolean;
  before?: string;
  after?: string;
  depth?: number;
};

/**
 * Stands in for `<br>` until a block splits its content into lines; a private
 * use character, so no text and no whitespace pattern can produce or eat it.
 */
export const HARD_BREAK = '\uE000';

// Maps and sets, not object literals: tag names come from the message, and a
// name like `constructor` must not find an inherited member. Entity names are
// looked up in the named-reference set with `Object.hasOwn` for the same reason.
const EMPHASIS_DELIMITERS: ReadonlyMap<string, string> = new Map([
  ['b', '**'],
  ['strong', '**'],
  ['i', '*'],
  ['em', '*'],
  ['s', '~~'],
  ['del', '~~'],
  ['strike', '~~'],
]);
// The attributes markdown keeps (or that change nothing in the app); any other
// attribute keeps the element HTML.
const KEPT_ATTRIBUTES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['a', new Set(['href', 'title', 'target', 'rel'])],
  ['img', new Set(['src', 'alt', 'title'])],
]);
const MAX_CODE_POINT = 1_114_111;

const WHITESPACE_RUN = /\s+/g;
const ENTITY = /&(#\d{1,7}|#[xX][\da-fA-F]{1,6}|[a-zA-Z][a-zA-Z\d]*);/g;
const SPACE = /\s/u;
const PUNCTUATION = /[\p{P}\p{S}]/u;
const EDGE_WHITESPACE = /^(\s*)([\s\S]*?)(\s*)$/;
// The inline syntax markdown reads in ordinary text: an escape, a code span,
// emphasis, strikethrough, a link or image label, and an HTML tag or autolink.
const MARKDOWN_SYNTAX = /[\\`*_[\]~<]/g;
// A bare URL or address the renderer links on its own. It is copied exactly:
// a backslash inside it would become part of the link text and its target.
const AUTOLINK_RUN =
  /(?:https?:\/\/|www\.)[^\s<>]+|[a-zA-Z\d.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z\d-]+(?:\.[a-zA-Z\d-]+)+/g;

/**
 * Escapes the markdown syntax inside text copied out of HTML, so the characters
 * render as the source element held them (`a*b*c` stays three asterisks). The
 * delimiters the converter generates for real emphasis, code, links and images
 * are added after this and stay unescaped, and a bare URL or address keeps the
 * characters that make it a link.
 */
function escapeText(source: string): string {
  let escaped = '';
  let cursor = 0;
  for (const match of source.matchAll(AUTOLINK_RUN)) {
    const run = match[0];
    escaped += source.slice(cursor, match.index).replaceAll(MARKDOWN_SYNTAX, String.raw`\$&`) + run;
    cursor = match.index + run.length;
  }
  return escaped + source.slice(cursor).replaceAll(MARKDOWN_SYNTAX, String.raw`\$&`);
}

/**
 * A run of inline markdown. Emphasis keeps its delimiter apart until it is
 * joined, because markdown decides from the characters around `**` whether it
 * opens and closes; plain text has an empty delimiter.
 */
type InlinePiece = { delimiter: string; lead: string; core: string; trail: string };

const text = (core: string): InlinePiece => ({ delimiter: '', lead: '', core, trail: '' });

/**
 * Collapses whitespace as HTML does, except inside code spans, whose spaces
 * markdown keeps. Every other run is escaped, so the markdown syntax a copied
 * text node holds renders as the characters the source had; a code span the
 * source already wrote in markdown keeps its backticks.
 */
function renderText(context: ConvertContext, start: number, end: number): string {
  const { value, masks } = context;
  let low = 0;
  let high = masks.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((masks[middle]?.end ?? 0) <= start) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  let rendered = '';
  let cursor = start;
  for (let maskIndex = low; maskIndex < masks.length; maskIndex += 1) {
    const mask = masks[maskIndex];
    if (mask === undefined || mask.start >= end) {
      break;
    }
    const maskStart = Math.max(mask.start, cursor);
    const maskEnd = Math.min(mask.end, end);
    rendered += escapeText(value.slice(cursor, maskStart).replace(WHITESPACE_RUN, ' '));
    rendered += value.slice(maskStart, maskEnd).replaceAll('\n', ' ');
    cursor = maskEnd;
  }
  return rendered + escapeText(value.slice(cursor, end).replace(WHITESPACE_RUN, ' '));
}

/** Decodes the entities code text needs as characters; null for a name the HTML set does not define. */
export function decodeEntities(source: string): string | null {
  for (const [, body = ''] of source.matchAll(ENTITY)) {
    if (!body.startsWith('#') && !Object.hasOwn(characterEntities, body)) {
      return null;
    }
  }
  return source.replace(ENTITY, (entity, body: string) => {
    if (!body.startsWith('#')) {
      return characterEntities[body] ?? entity;
    }
    const hex = body[1] === 'x' || body[1] === 'X';
    const codePoint = hex ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
    return codePoint > 0 && codePoint <= MAX_CODE_POINT ? String.fromCodePoint(codePoint) : entity;
  });
}

// When the walk is already this deep, it stops recursing: `inlineContent`
// refuses any further element node by returning null and the caller falls
// back to the element's raw HTML slice. The bound keeps message-controlled
// nesting from consuming a stack frame per level, whether or not the next
// element would have a lossless markdown form.
const MAX_INLINE_DEPTH = 128;

// CommonMark's flanking rules: `**x**` is emphasis only when the opening run is
// left-flanking and the closing run right-flanking, judged from the characters
// around each run. The value's edges count as whitespace.
function delimiterFits(before: string | undefined, core: string, after: string | undefined) {
  const isSpace = (char: string | undefined) => char === undefined || SPACE.test(char);
  const isPunctuation = (char: string | undefined) => char !== undefined && PUNCTUATION.test(char);
  const first = core[0];
  const last = core.at(-1);
  const opens =
    !isSpace(first) && (!isPunctuation(first) || isSpace(before) || isPunctuation(before));
  const closes = !isSpace(last) && (!isPunctuation(last) || isSpace(after) || isPunctuation(after));
  // `**x\**` escapes its own closing run, and a break at an edge splits the
  // emphasis across lines.
  return (
    opens &&
    closes &&
    !core.endsWith('\\') &&
    !core.startsWith(HARD_BREAK) &&
    !core.endsWith(HARD_BREAK)
  );
}

/**
 * Joins inline pieces; null when an emphasis would not parse back as emphasis,
 * or when two backtick runs would touch, inside the run or at its edges:
 * `a``b` reads as one code span, so adjacent `<kbd>`/`<code>` keep their HTML.
 */
function joinInline(pieces: readonly InlinePiece[], options: InlineOptions): string | null {
  let joined = '';
  // The last character `joined` holds, kept beside it: reading one back from the
  // string flattens the growing result on every part, so joining would cost a
  // pass over the output per piece instead of one pass in total. Set inside
  // `append`, which flow analysis does not follow, hence the cast.
  let last = undefined as string | undefined;
  // Set inside `append`, which flow analysis does not follow.
  let backticksTouch = false as boolean;
  // Collapsing across piece edges, as HTML collapses whitespace across tags.
  const append = (part: string) => {
    backticksTouch ||=
      part.startsWith('`') && (joined === '' ? options.before === '`' : last === '`');
    const written = last === ' ' && part.startsWith(' ') ? part.slice(1) : part;
    joined += written;
    if (written !== '') {
      last = written.at(-1);
    }
  };
  // For each piece, the first character it contributes or, when every field is
  // empty, the first one any later piece does; filled backwards so an emphasis
  // run can see what follows it without rebuilding the pieces after it.
  const ownFrom: (string | undefined)[] = Array.from(
    { length: pieces.length + 1 },
    (): string | undefined => undefined
  );
  for (let index = pieces.length - 1; index >= 0; index -= 1) {
    const piece = pieces.at(index);
    ownFrom[index] = piece?.lead[0] ?? piece?.delimiter[0] ?? piece?.core[0] ?? ownFrom[index + 1];
  }
  for (const [index, piece] of pieces.entries()) {
    append(piece.lead);
    if (piece.delimiter !== '') {
      const next = piece.trail[0] ?? ownFrom[index + 1];
      const previous = last ?? options.before;
      if (!delimiterFits(previous, piece.core, next ?? options.after)) {
        return null;
      }
    }
    append(piece.delimiter + piece.core + piece.delimiter);
    append(piece.trail);
  }
  return backticksTouch || (last === '`' && options.after === '`') ? null : joined;
}

function linkDestination(href: string): string | null {
  if (href === '' || /[\n<>\\]/.test(href)) {
    return null;
  }
  return /[\s()]/.test(href) ? `<${href}>` : href;
}

function linkTitle(title: string | undefined): string | null {
  if (title === undefined) {
    return '';
  }
  return title.includes('\n') ? null : ` "${title.replaceAll(/["\\]/g, String.raw`\$&`)}"`;
}

function bracketsBalanced(content: string): boolean {
  let depth = 0;
  for (let index = 0; index < content.length && depth >= 0; index += 1) {
    const char = content[index];
    if (char === '\\') {
      index += 1;
    } else if (char === '[') {
      depth += 1;
    } else if (char === ']') {
      depth -= 1;
    }
  }
  return depth === 0;
}

function codeSpan(context: ConvertContext, element: HtmlElement): string | null {
  if (element.children.some(child => child.kind === 'element')) {
    return null;
  }
  const decoded = decodeEntities(context.value.slice(element.contentStart, element.contentEnd));
  if (decoded === null) {
    return null;
  }
  const content = decoded.replace(WHITESPACE_RUN, ' ');
  if (content === '') {
    return '';
  }
  let longest = 0;
  for (const run of content.matchAll(/`+/g)) {
    longest = Math.max(longest, run[0].length);
  }
  const fence = '`'.repeat(longest + 1);
  // Markdown strips one space from each side of a code span; pad so the
  // content's own edge spaces and backticks survive.
  const pad =
    content.startsWith('`') ||
    content.endsWith('`') ||
    (content.startsWith(' ') && content.endsWith(' ') && content.trim() !== '')
      ? ' '
      : '';
  return `${fence}${pad}${content}${pad}${fence}`;
}

/**
 * The script form of a text-only `sub`/`sup`; null when it has none. Edge
 * whitespace has no script form either, so content that needs it stays HTML.
 */
function scriptText(context: ConvertContext, element: HtmlElement): string | null {
  if (element.children.some(child => child.kind === 'element')) {
    return null;
  }
  const decoded = decodeEntities(context.value.slice(element.contentStart, element.contentEnd));
  return decoded === null ? null : toScriptText(decoded, element.name === 'sup' ? 'sup' : 'sub');
}

function elementPiece(
  context: ConvertContext,
  element: HtmlElement,
  options: InlineOptions
): InlinePiece | null {
  const depth = options.depth ?? 0;
  const delimiter = EMPHASIS_DELIMITERS.get(element.name);
  if (delimiter !== undefined) {
    const neighbour = delimiter[0];
    const inner = inlineContent(context, element.children, {
      ...options,
      before: neighbour,
      after: neighbour,
      depth: depth + 1,
    });
    const [, lead = '', core = '', trail = ''] = EDGE_WHITESPACE.exec(inner ?? '') ?? [];
    if (inner === null) {
      return null;
    }
    return core === '' ? text(lead + trail) : { delimiter, lead, core, trail };
  }
  if (element.name === 'code' || element.name === 'kbd') {
    // A key reads as inline code: the native renderer draws it on the line's
    // baseline, where an offset key box would be clipped on iOS.
    const code = codeSpan(context, element);
    return code === null ? null : text(code);
  }
  if (element.name === 'sub' || element.name === 'sup') {
    const scripted = scriptText(context, element);
    return scripted === null ? null : text(scripted);
  }
  if (element.name === 'br') {
    return options.allowBreak ? text(HARD_BREAK) : null;
  }
  if (element.name === 'img') {
    const src = element.attributes.get('src') ?? '';
    const destination = classifyMarkdownImageUri(src) === 'https' ? linkDestination(src) : null;
    const title = linkTitle(element.attributes.get('title'));
    if (destination === null || title === null) {
      return null;
    }
    const alt = (element.attributes.get('alt') ?? '')
      .replace(WHITESPACE_RUN, ' ')
      .replaceAll(/[\\[\]]/g, String.raw`\$&`);
    return text(`![${alt}](${destination}${title})`);
  }
  if (element.name !== 'a' || options.inLink) {
    return null;
  }
  const destination = linkDestination(element.attributes.get('href') ?? '');
  const title = linkTitle(element.attributes.get('title'));
  const label = inlineContent(context, element.children, {
    ...options,
    inLink: true,
    before: '[',
    after: ']',
    depth: depth + 1,
  });
  if (destination === null || title === null || label === null || !bracketsBalanced(label)) {
    return null;
  }
  return text(`[${label.trim()}](${destination}${title})`);
}

function inlinePiece(
  context: ConvertContext,
  node: HtmlNode,
  options: InlineOptions
): InlinePiece | null {
  if (node.kind === 'text') {
    return text(renderText(context, node.start, node.end));
  }
  const kept = KEPT_ATTRIBUTES.get(node.name);
  const attributesKept = [...node.attributes.keys()].every(name => kept?.has(name) === true);
  if (node.malformed || node.containsBlockCode || !attributesKept) {
    return null;
  }
  return elementPiece(context, node, options);
}

/** Inline markdown for `nodes`, or null when any of them has no lossless markdown form. */
export function inlineContent(
  context: ConvertContext,
  nodes: readonly HtmlNode[],
  options: InlineOptions
): string | null {
  const depth = options.depth ?? 0;
  const pieces: InlinePiece[] = [];
  for (const node of nodes) {
    if (node.kind !== 'text' && depth >= MAX_INLINE_DEPTH) {
      return null;
    }
    const piece = inlinePiece(context, node, options);
    if (piece === null) {
      return null;
    }
    pieces.push(piece);
  }
  return joinInline(pieces, options);
}
