import { highlightLine, type HighlightToken } from '@/lib/pr-review/diff/highlight';

/**
 * The prior tail line a resumed walk keeps so its first pull can reuse the
 * stable token prefix instead of re-highlighting the whole growing line.
 */
export type TailReuse = {
  readonly text: string;
  readonly tokens: readonly HighlightToken[];
};

function isPlainTokenBoundary(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  if (code >= 0x80) {
    return false;
  }
  return !(
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 36 ||
    code === 95
  );
}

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

/**
 * Re-highlight only the mutable end of an unterminated line that grew since
 * the previous publish. Every token before the trailing token is stable, and a
 * trailing plain token keeps its prefix through the last whitespace or
 * punctuation boundary — the source a fresh highlight of the whole line would
 * classify independently of the appended characters. Building the suffix
 * uncached keeps growing streaming prefixes out of the shared line cache.
 */
export function highlightAppendedTail(
  previous: TailReuse,
  nextText: string,
  language: string | null
): HighlightToken[] {
  const prefixTokens: HighlightToken[] = [];
  let prefixLength = 0;
  for (const token of previous.tokens.slice(0, -1)) {
    prefixTokens.push(token);
    prefixLength += token.text.length;
  }
  const last = previous.tokens.at(-1);
  if (last?.className === null) {
    let boundary = -1;
    for (let index = last.text.length - 1; index >= 0; index -= 1) {
      const char = last.text[index];
      if (char !== undefined && isPlainTokenBoundary(char)) {
        boundary = index;
        break;
      }
    }
    // Whitespace cannot join appended characters into a token, so a plain
    // prefix may end after it. Punctuation can (`/` + `/` forms a comment,
    // `=` + `>` an arrow), so keep the prefix only through the character
    // before it and let the suffix re-highlight from the punctuation.
    const boundaryChar = boundary >= 0 ? last.text[boundary] : undefined;
    let keep = 0;
    if (boundary >= 0) {
      keep =
        boundaryChar !== undefined && isPlainWhitespace(boundaryChar) ? boundary + 1 : boundary;
    }
    if (keep > 0) {
      prefixTokens.push(
        keep === last.text.length ? last : { text: last.text.slice(0, keep), className: null }
      );
      prefixLength += keep;
    }
  }
  const stableLength = Math.min(prefixLength, previous.text.length);
  const suffix = highlightLine(nextText.slice(stableLength), language, { cache: false });
  return appendHighlightTokens(prefixTokens, suffix);
}
