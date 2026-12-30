import { highlightLine, type HighlightToken } from '@/lib/pr-review/diff/highlight';

/**
 * The prior tail line a resumed walk keeps so its first pull can reuse the
 * stable token prefix instead of re-highlighting the whole growing line.
 */
export type TailReuse = {
  readonly text: string;
  readonly tokens: readonly HighlightToken[];
};

// Tokens re-highlighted with the appended suffix on the first attempt. Keeping
// this window small bounds the work for a growing line, while re-tokenizing the
// window also catches lookahead rules that can begin a few tokens back (for
// example a regexp literal that only becomes valid once its closing `/` is
// visible). A mismatch grows the window until the whole line is re-highlighted.
const INITIAL_REUSE_WINDOW = 6;

// Closing delimiters that can complete a lookahead-delimited highlighter mode
// whose opener was tokenized as ordinary text. The opener is looked up in the
// previous plain tokens so a completed mode grows the reuse window only back to
// that opener instead of falling back to the whole line.
const CLOSER_OPENERS: ReadonlyMap<string, CloserOpener> = new Map([
  ['/', { opener: '/', sameChar: true }],
  ['*', { opener: '*', sameChar: true }],
  ['"', { opener: '"', sameChar: true }],
  ["'", { opener: "'", sameChar: true }],
  ['`', { opener: '`', sameChar: true }],
  ['_', { opener: '_', sameChar: true }],
  ['~', { opener: '~', sameChar: true }],
  ['|', { opener: '|', sameChar: true }],
  [')', { opener: '(', sameChar: false }],
  [']', { opener: '[', sameChar: false }],
  ['}', { opener: '{', sameChar: false }],
  ['>', { opener: '<', sameChar: false }],
]);

function appendHighlightTokens(
  prefix: readonly HighlightToken[],
  suffix: readonly HighlightToken[]
): HighlightToken[] {
  // Preserve the highlighter's token boundaries: adjacent plain tokens can
  // exist in a fresh highlight, and merging them would change the chunk shape.
  if (prefix.length === 0) {
    return [...suffix];
  }
  if (suffix.length === 0) {
    return [...prefix];
  }
  return [...prefix, ...suffix];
}

/**
 * Characters one retained tail reuse charges against the walk cache budget:
 * the token text plus the per-token object charge.
 */
export function tailReuseWeight(reuse: TailReuse | null, tokenCharge: number): number {
  if (reuse === null) {
    return 0;
  }
  let characters = 0;
  for (const token of reuse.tokens) {
    characters += token.text.length;
  }
  return characters + reuse.tokens.length * tokenCharge;
}

function tokensLengthFrom(tokens: readonly HighlightToken[], start: number): number {
  let length = 0;
  for (let index = start; index < tokens.length; index += 1) {
    length += tokens[index]?.text.length ?? 0;
  }
  return length;
}

/**
 * Whether `fresh` still starts with the tokenization `previous` had before its
 * final token. The final previous token is re-highlighted with the appended
 * suffix, so it may grow or change class (a closing JSON key `"k"` becomes an
 * attribute once `:` arrives); any earlier change means appending text
 * re-tokenized the reused prefix, so the prefix cannot be reused.
 */
function matchesPreviousPrefix(
  previous: readonly HighlightToken[],
  fresh: readonly HighlightToken[]
): boolean {
  const comparedLength = previous.length - 1;
  if (fresh.length < previous.length) {
    return false;
  }
  for (let index = 0; index < comparedLength; index += 1) {
    const oldToken = previous[index];
    const freshToken = fresh[index];
    if (oldToken === undefined || freshToken === undefined) {
      return false;
    }
    if (oldToken.className !== freshToken.className || oldToken.text !== freshToken.text) {
      return false;
    }
  }
  const oldLast = previous[comparedLength];
  const freshLast = fresh[comparedLength];
  if (oldLast === undefined || freshLast === undefined) {
    return false;
  }
  return freshLast.text.startsWith(oldLast.text);
}

function findMatchingSquareOpen(text: string, closeIndex: number): number {
  let depth = 0;
  for (let index = closeIndex; index >= 0; index -= 1) {
    const char = text[index];
    if (char === ']') {
      depth += 1;
    } else if (char === '[') {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

function findMatchingParenOpen(text: string, closeIndex: number): number {
  let depth = 0;
  for (let index = closeIndex; index >= 0; index -= 1) {
    const char = text[index];
    if (char === ')') {
      depth += 1;
    } else if (char === '(') {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

function findParenOpenerOffset(text: string, closerIndex: number, previousLength: number): number {
  const paren = findMatchingParenOpen(text, closerIndex);
  if (paren < 0) {
    return -1;
  }
  if (paren > 0 && text[paren - 1] === ']') {
    const square = findMatchingSquareOpen(text, paren - 1);
    if (square >= 0 && square < previousLength) {
      return square;
    }
  }
  return paren < previousLength ? paren : -1;
}

function findSquareOpenerOffset(text: string, closerIndex: number, previousLength: number): number {
  let square = findMatchingSquareOpen(text, closerIndex);
  while (square > 0 && text[square - 1] === ']') {
    const previous = findMatchingSquareOpen(text, square - 1);
    if (previous < 0) {
      break;
    }
    square = previous;
  }
  return square >= 0 && square < previousLength ? square : -1;
}

type CloserOpener = {
  readonly opener: string;
  readonly sameChar: boolean;
};

function findGenericOpenerOffset(
  text: string,
  search: {
    readonly searchEnd: number;
    readonly previousLength: number;
    readonly pair: CloserOpener;
  }
): number {
  const { searchEnd, previousLength, pair } = search;
  const { opener, sameChar } = pair;
  let limit = searchEnd;
  if (sameChar) {
    while (limit > 0 && text[limit - 1] === opener) {
      limit -= 1;
    }
  }
  if (limit <= 0) {
    return -1;
  }
  let index = text.lastIndexOf(opener, limit - 1);
  if (index < 0) {
    return -1;
  }
  if (sameChar) {
    while (index > 0 && text[index - 1] === opener) {
      index -= 1;
    }
  }
  return index < previousLength ? index : -1;
}

function findCloserOpenerOffset(
  text: string,
  closer: string,
  search: {
    readonly index: number;
    readonly previousLength: number;
    readonly pair: CloserOpener;
  }
): number {
  if (closer === ')') {
    return findParenOpenerOffset(text, search.index, search.previousLength);
  }
  if (closer === ']') {
    return findSquareOpenerOffset(text, search.index, search.previousLength);
  }
  return findGenericOpenerOffset(text, {
    searchEnd: search.index,
    previousLength: search.previousLength,
    pair: search.pair,
  });
}

function tokenIndexAtOffset(
  tokens: readonly HighlightToken[],
  textLength: number,
  offset: number
): number {
  let end = textLength;
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index];
    if (token === undefined) {
      return -1;
    }
    const start = end - token.text.length;
    if (offset >= start) {
      return index;
    }
    end = start;
  }
  return -1;
}

function findCloserOpenerToken(
  tokens: readonly HighlightToken[],
  previousText: string,
  nextText: string
): number {
  const previousLength = previousText.length;
  let earliest = tokens.length;
  for (let offset = previousLength; offset < nextText.length; offset += 1) {
    const closer = nextText[offset];
    const pair = closer === undefined ? undefined : CLOSER_OPENERS.get(closer);
    if (closer !== undefined && pair !== undefined) {
      const openerOffset = findCloserOpenerOffset(nextText, closer, {
        index: offset,
        previousLength,
        pair,
      });
      if (openerOffset >= 0) {
        const tokenIndex = tokenIndexAtOffset(tokens, previousLength, openerOffset);
        if (tokens[tokenIndex]?.className === null) {
          earliest = Math.min(earliest, tokenIndex);
        }
      }
    }
  }
  return earliest;
}

/**
 * Re-highlight only the mutable end of an unterminated line that grew since
 * the previous publish. Token boundaries are reused, but never whitespace
 * inside a token: a lookahead-delimited token can start inside a plain run
 * (a regexp literal beginning at `/` before a space), so the reused token
 * prefix is verified by re-highlighting a bounded token window with the
 * appended suffix. If that window's tokenization changes, the window expands
 * until it reaches the start of the line, which always matches a fresh
 * highlight exactly. When appended text closes a lookahead mode whose opener
 * sits in the reused plain tokens (for example a Markdown link's `[`), the
 * window starts at that opener instead of re-highlighting the whole line.
 * Building the suffix uncached keeps growing streaming prefixes out of the
 * shared line cache.
 */
export function highlightAppendedTail(
  previous: TailReuse,
  nextText: string,
  language: string | null
): HighlightToken[] {
  const tokens = previous.tokens;
  if (tokens.length === 0 || !nextText.startsWith(previous.text)) {
    return highlightLine(nextText, language, { cache: false });
  }
  // Keep the last previous token in the window so its growth can be verified;
  // a line with a single token has no safe boundary to split at yet.
  const maxWindow = tokens.length <= 1 ? tokens.length : tokens.length - 1;
  let reuseWindow = Math.min(INITIAL_REUSE_WINDOW, maxWindow);
  const openerStart = findCloserOpenerToken(tokens, previous.text, nextText);
  if (openerStart < tokens.length) {
    reuseWindow = Math.max(reuseWindow, tokens.length - openerStart);
  }
  for (;;) {
    const start = Math.max(0, tokens.length - reuseWindow);
    const startOffset = Math.min(
      previous.text.length - tokensLengthFrom(tokens, start),
      previous.text.length
    );
    const fresh = highlightLine(nextText.slice(startOffset), language, { cache: false });
    if (start === 0 || matchesPreviousPrefix(tokens.slice(start), fresh)) {
      return appendHighlightTokens(tokens.slice(0, start), fresh);
    }
    reuseWindow = Math.min(tokens.length, reuseWindow * 2);
  }
}
