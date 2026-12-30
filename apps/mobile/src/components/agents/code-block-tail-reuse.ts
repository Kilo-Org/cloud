import { highlightLine, type HighlightToken } from '@/lib/pr-review/diff/highlight';

/**
 * The prior tail line a resumed walk keeps so its first pull can reuse the
 * stable token prefix instead of re-highlighting the whole growing line.
 */
export type TailReuse = {
  readonly text: string;
  readonly tokens: readonly HighlightToken[];
};

function isPlainWhitespace(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return (code >= 9 && code <= 13) || code === 32 || code === 160;
}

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

type StableBoundary = {
  readonly tokenIndex: number;
  readonly token: HighlightToken;
  readonly keep: number;
};

function findStableBoundary(tokens: readonly HighlightToken[]): StableBoundary | null {
  for (let tokenIndex = tokens.length - 1; tokenIndex >= 0; tokenIndex -= 1) {
    const token = tokens[tokenIndex];
    if (token?.className === null) {
      let boundary = -1;
      for (let index = token.text.length - 1; index >= 0; index -= 1) {
        const char = token.text[index];
        if (char !== undefined && isPlainWhitespace(char)) {
          boundary = index;
          break;
        }
      }
      if (boundary >= 0) {
        return { tokenIndex, token, keep: boundary + 1 };
      }
    }
  }
  return null;
}

/**
 * Re-highlight only the mutable end of an unterminated line that grew since
 * the previous publish. Tokens before the last plain whitespace boundary are
 * stable — appended characters cannot join a token across whitespace — so the
 * suffix starts there. Everything after that boundary is re-highlighted:
 * punctuation can form a comment or operator, a classed token can absorb
 * appended characters (`1` + `e5`, `0x` + `ab`), and a partial identifier can
 * extend. Building the suffix uncached keeps growing streaming prefixes out of
 * the shared line cache.
 */
export function highlightAppendedTail(
  previous: TailReuse,
  nextText: string,
  language: string | null
): HighlightToken[] {
  const tokens = previous.tokens;
  const boundary = findStableBoundary(tokens);
  const prefixTokens =
    boundary === null
      ? []
      : [
          ...tokens.slice(0, boundary.tokenIndex),
          boundary.keep === boundary.token.text.length
            ? boundary.token
            : { text: boundary.token.text.slice(0, boundary.keep), className: null },
        ];
  let stableLength = 0;
  for (const token of prefixTokens) {
    stableLength += token.text.length;
  }
  const suffix = highlightLine(nextText.slice(stableLength), language, { cache: false });
  return appendHighlightTokens(prefixTokens, suffix);
}
