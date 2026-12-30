import { type HighlightToken } from '@/lib/pr-review/diff/highlight';

type OpenerPositions = {
  first: number;
  lastPos: number;
  lastRunStart: number;
  prevRunStart: number;
};

/**
 * Where each potential lookahead opener last appeared in a growing tail line.
 * Carried with `TailReuse` so a closer appended farther than the bounded
 * lookback can still find its opener without rescanning the whole line.
 */
export type TailOpenerIndex = {
  readonly positions: ReadonlyMap<string, OpenerPositions>;
  readonly trailingBackslashParity: boolean;
};

type MutableOpenerIndex = {
  positions: Map<string, OpenerPositions>;
  trailingBackslashParity: boolean;
};

export type CloserOpenerSearch = {
  readonly earliest: number;
  readonly openers: TailOpenerIndex;
};

type CloserOpener = { readonly opener: string; readonly sameChar: boolean };

type OpenerMatch = {
  readonly offset: number;
  readonly unmatched: boolean;
};

type OpenSearch = {
  readonly text: string;
  readonly previousLength: number;
  readonly openers: ReadonlyMap<string, OpenerPositions>;
  readonly index: number;
};

type CloserSearch = OpenSearch & {
  readonly char: string;
  readonly pair: CloserOpener;
};

const MAX_OPENER_LOOKBACK = 256;
const SQUARE = { openChar: '[', closeChar: ']' };
const PAREN = { openChar: '(', closeChar: ')' };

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

const OPENER_CHARS: ReadonlySet<string> = new Set(
  [...CLOSER_OPENERS.values()].map(pair => pair.opener)
);

function cloneOpenerIndex(index: TailOpenerIndex): MutableOpenerIndex {
  const positions = new Map<string, OpenerPositions>();
  for (const [opener, value] of index.positions) {
    positions.set(opener, { ...value });
  }
  return { positions, trailingBackslashParity: index.trailingBackslashParity };
}

function updateOpener(
  positions: Map<string, OpenerPositions>,
  opener: string,
  offset: number
): void {
  const existing = positions.get(opener);
  if (existing === undefined) {
    positions.set(opener, {
      first: offset,
      lastPos: offset,
      lastRunStart: offset,
      prevRunStart: -1,
    });
  } else if (existing.lastPos === offset - 1) {
    existing.lastPos = offset;
  } else {
    existing.prevRunStart = existing.lastRunStart;
    existing.lastRunStart = offset;
    existing.lastPos = offset;
  }
}

/**
 * Build the opener index for a line pulled without a prior tail to resume.
 */
export function createTailOpenerIndex(text: string): TailOpenerIndex {
  const index: MutableOpenerIndex = { positions: new Map(), trailingBackslashParity: false };
  for (let offset = 0; offset < text.length; offset += 1) {
    const char = text[offset] ?? '';
    const escaped = index.trailingBackslashParity;
    if (char === '\\') {
      index.trailingBackslashParity = !index.trailingBackslashParity;
    } else {
      index.trailingBackslashParity = false;
      if (!escaped && OPENER_CHARS.has(char)) {
        updateOpener(index.positions, char, offset);
      }
    }
  }
  return index;
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let position = index - 1; position >= 0 && text[position] === '\\'; position -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function findMatchingBracketOpen(
  text: string,
  closeIndex: number,
  search: { readonly openChar: string; readonly closeChar: string; readonly minIndex: number }
): OpenerMatch | null {
  const { openChar, closeChar, minIndex } = search;
  let depth = 0;
  let earliestOpen = -1;
  for (let index = closeIndex; index >= minIndex; index -= 1) {
    const char = text[index];
    const escaped = (char === closeChar || char === openChar) && isEscaped(text, index);
    if (!escaped) {
      if (char === closeChar) {
        depth += 1;
      } else if (char === openChar) {
        depth -= 1;
        if (depth === 0) {
          return { offset: index, unmatched: false };
        }
        // An unmatched closer inside a label raises the depth past the outer
        // opener; keeping the leftmost opener lets the caller fall back to it.
        earliestOpen = index;
      }
    }
  }
  return earliestOpen >= 0 ? { offset: earliestOpen, unmatched: true } : null;
}

function firstOpenerBefore(search: OpenSearch, opener: string): number {
  const positions = search.openers.get(opener);
  if (positions === undefined || positions.first >= search.previousLength) {
    return -1;
  }
  return positions.first;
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

function findSquareOpenerOffset(search: OpenSearch): number {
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
    return firstOpenerBefore(search, '[');
  }
  if (!square.unmatched) {
    return square.offset < search.previousLength ? square.offset : -1;
  }
  const earliest = firstOpenerBefore(search, '[');
  if (earliest >= 0) {
    return earliest;
  }
  return square.offset < search.previousLength ? square.offset : -1;
}

function findParenOpenerOffset(search: CloserSearch): number {
  const minIndex = Math.max(0, search.index - MAX_OPENER_LOOKBACK);
  let paren = findMatchingBracketOpen(search.text, search.index, { ...PAREN, minIndex });
  if (paren === null) {
    return fallbackOpenerBefore({ ...search, pair: { opener: '(', sameChar: false } });
  }
  if (paren.unmatched) {
    const earliest = firstOpenerBefore(search, '(');
    if (earliest >= 0) {
      paren = { offset: earliest, unmatched: true };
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
  return fallbackOpenerBefore(search);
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
