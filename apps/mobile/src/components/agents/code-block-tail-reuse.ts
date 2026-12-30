import { highlightLine, type HighlightToken } from '@/lib/pr-review/diff/highlight';

import {
  createTailOpenerIndex,
  findCloserOpenerToken,
  type TailOpenerIndex,
} from './code-block-tail-openers';

/**
 * The prior tail line a resumed walk keeps so its first pull can reuse the
 * stable token prefix instead of re-highlighting the whole growing line.
 */
export type TailReuse = {
  readonly text: string;
  readonly tokens: readonly HighlightToken[];
  readonly openers: TailOpenerIndex;
};

type AppendedTailHighlight = {
  readonly tokens: HighlightToken[];
  readonly openers: TailOpenerIndex;
};

// Tokens re-highlighted with the appended suffix on the first attempt. Keeping
// this window small bounds the work for a growing line, while re-tokenizing the
// window also catches lookahead rules that can begin a few tokens back (for
// example a regexp literal that only becomes valid once its closing `/` is
// visible). A mismatch grows the window until the whole line is re-highlighted.
const INITIAL_REUSE_WINDOW = 6;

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
): AppendedTailHighlight {
  const tokens = previous.tokens;
  if (tokens.length === 0 || !nextText.startsWith(previous.text)) {
    return {
      tokens: highlightLine(nextText, language, { cache: false }),
      openers: createTailOpenerIndex(nextText),
    };
  }
  // Keep the last previous token in the window so its growth can be verified;
  // a line with a single token has no safe boundary to split at yet.
  const maxWindow = tokens.length <= 1 ? tokens.length : tokens.length - 1;
  let reuseWindow = Math.min(INITIAL_REUSE_WINDOW, maxWindow);
  const found = findCloserOpenerToken(tokens, nextText, {
    previousLength: previous.text.length,
    openers: previous.openers,
  });
  if (found.earliest < tokens.length) {
    reuseWindow = Math.max(reuseWindow, tokens.length - found.earliest);
  }
  for (;;) {
    const start = Math.max(0, tokens.length - reuseWindow);
    const startOffset = Math.min(
      previous.text.length - tokensLengthFrom(tokens, start),
      previous.text.length
    );
    const fresh = highlightLine(nextText.slice(startOffset), language, { cache: false });
    if (start === 0 || matchesPreviousPrefix(tokens.slice(start), fresh)) {
      return {
        tokens: appendHighlightTokens(tokens.slice(0, start), fresh),
        openers: found.openers,
      };
    }
    reuseWindow = Math.min(tokens.length, reuseWindow * 2);
  }
}
