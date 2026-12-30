import { type HighlightToken } from '@/lib/pr-review/diff/highlight';

import {
  cloneOpenerIndex,
  CLOSER_OPENERS,
  type CloserOpener,
  createTailOpenerIndex,
  findMatchingBracketOpen,
  hasUnescapedSquareCloserBetween,
  MAX_OPENER_LOOKBACK,
  type MutableOpenerIndex,
  OPENER_CHARS,
  type OpenerPositions,
  PAREN,
  SQUARE,
  type SquareFallbackCache,
  type TailOpenerIndex,
  updateOpener,
} from './code-block-tail-opener-index';

export { createTailOpenerIndex };
export type { TailOpenerIndex };

type CloserOpenerSearch = {
  readonly earliest: number;
  readonly openers: TailOpenerIndex;
};

type OpenSearch = {
  readonly text: string;
  readonly previousLength: number;
  readonly openers: ReadonlyMap<string, OpenerPositions>;
  readonly settled: MutableOpenerIndex['settled'];
  readonly squareFallback: SquareFallbackCache;
  readonly index: number;
};

type CloserSearch = OpenSearch & {
  readonly char: string;
  readonly pair: CloserOpener;
};

function firstOpenerBefore(search: OpenSearch, opener: string): number {
  const positions = search.openers.get(opener);
  if (positions === undefined || positions.first >= search.previousLength) {
    return -1;
  }
  return positions.first;
}

function latestSquareOpenerBefore(search: CloserSearch): number {
  // Resolve the earliest unescaped opener of the label itself: the latest `[`
  // can be nested inside the label or sit in the destination after the closing
  // `]`, and either would leave stale tokens in the reused prefix. Cache the
  // result for this closing `]` so repeated appended `)` characters do not
  // rescan a long label on every append.
  const cached = search.squareFallback;
  if (cached.closerIndex === search.index) {
    return cached.offset >= 0 && cached.offset < search.previousLength ? cached.offset : -1;
  }
  const match = findMatchingBracketOpen(search.text, search.index, { ...SQUARE, minIndex: 0 });
  const offset = match !== null ? match.offset : -1;
  cached.closerIndex = search.index;
  cached.offset = offset;
  return offset >= 0 && offset < search.previousLength ? offset : -1;
}

function fallbackOpenerBefore(search: CloserSearch): number {
  const { opener, sameChar } = search.pair;
  const positions = search.openers.get(opener);
  if (positions === undefined) {
    return -1;
  }
  let offset = positions.lastRunStart;
  if (sameChar && positions.lastPos === search.index - 1) {
    offset = positions.prevRunStart;
  }
  return offset >= 0 && offset < search.previousLength ? offset : -1;
}

/**
 * Resolve an opener from the carried index without paying for the same far
 * fallback on every appended closer. A far fallback is only useful when a
 * newly appended closer can complete a construct that starts at that opener;
 * repeated closers with no new opener of their own (a `>` after a far `<`, or
 * a `]` after a far `[`) would otherwise re-highlight the whole line each time.
 */
function resolveFarOpener(search: OpenSearch, opener: string, offset: number): number {
  if (offset < 0) {
    return -1;
  }
  const minIndex = Math.max(0, search.index - MAX_OPENER_LOOKBACK);
  if (offset >= minIndex) {
    return offset;
  }
  if (search.openers.get(opener) === undefined) {
    return offset;
  }
  const settled = search.settled.get(opener);
  if (settled?.offset === offset) {
    return -1;
  }
  search.settled.set(opener, { offset });
  return offset;
}

function findSquareOpenerOffset(search: CloserSearch): number {
  const minIndex = Math.max(0, search.index - MAX_OPENER_LOOKBACK);
  let square = findMatchingBracketOpen(search.text, search.index, { ...SQUARE, minIndex });
  while (square !== null && square.offset > minIndex && search.text[square.offset - 1] === ']') {
    const previous = findMatchingBracketOpen(search.text, square.offset - 1, {
      ...SQUARE,
      minIndex,
    });
    if (previous === null) {
      break;
    }
    square = previous;
  }
  if (square === null) {
    // A standalone `]` with no opener in the lookback is plain text, not the
    // closing delimiter of a markdown link. Only `)` (a link destination)
    // reaches back to an outer label opener beyond the lookback.
    if (search.char !== ')') {
      return -1;
    }
    return resolveFarOpener(search, '[', latestSquareOpenerBefore(search));
  }
  if (!square.unmatched) {
    const first = firstOpenerBefore(search, '[');
    if (
      first >= 0 &&
      first < minIndex &&
      first < square.offset &&
      !hasUnescapedSquareCloserBetween(search.text, first + 1, square.offset)
    ) {
      const resolved = resolveFarOpener(search, '[', first);
      if (resolved >= 0) {
        return resolved;
      }
    }
    return square.offset < search.previousLength ? square.offset : -1;
  }
  const earliest = firstOpenerBefore(search, '[');
  if (earliest >= 0) {
    if (earliest < minIndex && search.char !== ')') {
      return square.offset < search.previousLength ? square.offset : -1;
    }
    const resolved = resolveFarOpener(search, '[', earliest);
    if (resolved >= 0) {
      return resolved;
    }
  }
  return square.offset < search.previousLength ? square.offset : -1;
}

function findParenOpenerOffset(search: CloserSearch): number {
  const minIndex = Math.max(0, search.index - MAX_OPENER_LOOKBACK);
  let paren = findMatchingBracketOpen(search.text, search.index, { ...PAREN, minIndex });
  if (paren === null) {
    return resolveFarOpener(
      search,
      '(',
      fallbackOpenerBefore({ ...search, pair: { opener: '(', sameChar: false } })
    );
  }
  if (paren.unmatched) {
    const earliest = firstOpenerBefore(search, '(');
    if (earliest >= 0) {
      const resolved = resolveFarOpener(search, '(', earliest);
      if (resolved >= 0) {
        paren = { offset: resolved, unmatched: true };
      }
    }
  }
  if (paren.offset > 0 && search.text[paren.offset - 1] === ']') {
    const square = findSquareOpenerOffset({
      ...search,
      index: paren.offset - 1,
    });
    if (square >= 0) {
      return square;
    }
  }
  return paren.offset < search.previousLength ? paren.offset : -1;
}

function findGenericOpenerOffset(search: CloserSearch): number {
  const { opener, sameChar } = search.pair;
  const minIndex = Math.max(0, search.index - MAX_OPENER_LOOKBACK);
  let limit = search.index;
  if (sameChar) {
    while (limit > minIndex && search.text[limit - 1] === opener) {
      limit -= 1;
    }
  }
  if (limit > minIndex) {
    let index = -1;
    for (let cursor = limit - 1; cursor >= minIndex; cursor -= 1) {
      if (search.text[cursor] === opener) {
        index = cursor;
        break;
      }
    }
    if (index >= 0) {
      if (sameChar) {
        while (index > minIndex && search.text[index - 1] === opener) {
          index -= 1;
        }
      }
      return index < search.previousLength ? index : -1;
    }
  }
  return resolveFarOpener(search, opener, fallbackOpenerBefore(search));
}

function findCloserOpenerOffset(search: CloserSearch): number {
  if (search.char === ')') {
    return findParenOpenerOffset(search);
  }
  if (search.char === ']') {
    return findSquareOpenerOffset(search);
  }
  return findGenericOpenerOffset(search);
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

function closerTokenIndex(tokens: readonly HighlightToken[], search: CloserSearch): number {
  const openerOffset = findCloserOpenerOffset(search);
  if (openerOffset < 0) {
    return tokens.length;
  }
  const tokenIndex = tokenIndexAtOffset(tokens, search.previousLength, openerOffset);
  return tokens[tokenIndex]?.className === null ? tokenIndex : tokens.length;
}

export function findCloserOpenerToken(
  tokens: readonly HighlightToken[],
  nextText: string,
  search: { readonly previousLength: number; readonly openers: TailOpenerIndex }
): CloserOpenerSearch {
  const { previousLength, openers } = search;
  const working = cloneOpenerIndex(openers);
  let earliest = tokens.length;
  for (let offset = previousLength; offset < nextText.length; offset += 1) {
    const char = nextText[offset] ?? '';
    const escaped = working.trailingBackslashParity;
    if (char === '\\') {
      working.trailingBackslashParity = !working.trailingBackslashParity;
    } else {
      working.trailingBackslashParity = false;
      if (!escaped) {
        const pair = CLOSER_OPENERS.get(char);
        if (pair !== undefined) {
          earliest = Math.min(
            earliest,
            closerTokenIndex(tokens, {
              text: nextText,
              previousLength,
              openers: working.positions,
              settled: working.settled,
              squareFallback: working.squareFallback,
              index: offset,
              char,
              pair,
            })
          );
        }
        if (OPENER_CHARS.has(char)) {
          updateOpener(working.positions, char, offset);
        }
      }
    }
  }
  return { earliest, openers: working };
}
