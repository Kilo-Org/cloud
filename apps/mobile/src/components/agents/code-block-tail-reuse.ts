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

// Characters that can terminate a lookahead-delimited highlighter mode whose
// opener was tokenized as ordinary text (for example an unterminated regexp
// literal or an HTML tag). Appending one can reclassify text arbitrarily far
// before the bounded reuse window, so the line is re-highlighted whole.
const LOOKAHEAD_CLOSERS = new Set(['/', '*', '"', "'", '`', '>']);

function appendHighlightTokens(
  prefix: readonly HighlightToken[],
  suffix: readonly HighlightToken[]
): HighlightToken[] {
  if (prefix.length === 0) {
    return [...suffix];
  }
  if (suffix.length === 0) {
    return [...prefix];
  }
  const lastPrefix = prefix.at(-1);
  const firstSuffix = suffix.at(0);
  if (
    lastPrefix !== undefined &&
    firstSuffix !== undefined &&
    lastPrefix.className === null &&
    firstSuffix.className === null
  ) {
    return [
      ...prefix.slice(0, -1),
      { text: lastPrefix.text + firstSuffix.text, className: null },
      ...suffix.slice(1),
    ];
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

function tokensLength(tokens: readonly HighlightToken[], end: number): number {
  let length = 0;
  for (let index = 0; index < end; index += 1) {
    length += tokens[index]?.text.length ?? 0;
  }
  return length;
}

/**
 * Whether `fresh` still starts with the tokenization `previous` had. Only the
 * final previous token may grow to absorb appended characters; any change
 * before it means appending text changed how the reused prefix tokenizes, so
 * the prefix cannot be reused.
 */
function matchesPreviousPrefix(
  previous: readonly HighlightToken[],
  fresh: readonly HighlightToken[]
): boolean {
  if (fresh.length < previous.length) {
    return false;
  }
  for (let index = 0; index < previous.length; index += 1) {
    const oldToken = previous[index];
    const freshToken = fresh[index];
    if (oldToken === undefined || freshToken === undefined) {
      return false;
    }
    if (oldToken.className !== freshToken.className) {
      return false;
    }
    if (index === previous.length - 1) {
      if (!freshToken.text.startsWith(oldToken.text)) {
        return false;
      }
    } else if (oldToken.text !== freshToken.text) {
      return false;
    }
  }
  return true;
}

function containsLookaheadCloser(text: string): boolean {
  for (const char of text) {
    if (LOOKAHEAD_CLOSERS.has(char)) {
      return true;
    }
  }
  return false;
}

/**
 * Re-highlight only the mutable end of an unterminated line that grew since
 * the previous publish. Token boundaries are reused, but never whitespace
 * inside a token: a lookahead-delimited token can start inside a plain run
 * (a regexp literal beginning at `/` before a space), so the reused token
 * prefix is verified by re-highlighting a bounded token window with the
 * appended suffix. If that window's tokenization changes, the window expands
 * until it reaches the start of the line, which always matches a fresh
 * highlight exactly. Appending a character that can close a lookahead mode
 * re-highlights the whole line directly, because the opener may sit outside
 * the window; safe characters cannot reclassify the reused token prefix.
 * Building the suffix uncached keeps growing streaming prefixes out of the
 * shared line cache.
 */
export function highlightAppendedTail(
  previous: TailReuse,
  nextText: string,
  language: string | null
): HighlightToken[] {
  const tokens = previous.tokens;
  if (
    tokens.length === 0 ||
    !nextText.startsWith(previous.text) ||
    containsLookaheadCloser(nextText.slice(previous.text.length))
  ) {
    return highlightLine(nextText, language, { cache: false });
  }
  // Keep the last previous token in the window so its growth can be verified;
  // a line with a single token has no safe boundary to split at yet.
  const maxWindow = tokens.length <= 1 ? tokens.length : tokens.length - 1;
  let reuseWindow = Math.min(INITIAL_REUSE_WINDOW, maxWindow);
  for (;;) {
    const start = Math.max(0, tokens.length - reuseWindow);
    const startOffset = Math.min(tokensLength(tokens, start), previous.text.length);
    const fresh = highlightLine(nextText.slice(startOffset), language, { cache: false });
    if (start === 0 || matchesPreviousPrefix(tokens.slice(start), fresh)) {
      return appendHighlightTokens(tokens.slice(0, start), fresh);
    }
    reuseWindow = Math.min(tokens.length, reuseWindow * 2);
  }
}
