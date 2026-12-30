export type OpenerPositions = {
  first: number;
  lastPos: number;
  lastRunStart: number;
  prevRunStart: number;
};

type SettledOpener = {
  readonly offset: number;
};

export type SquareFallbackCache = {
  closerIndex: number;
  offset: number;
};

/**
 * Where each potential lookahead opener last appeared in a growing tail line.
 * Carried with `TailReuse` so a closer appended farther than the bounded
 * lookback can still find its opener without rescanning the whole line.
 */
export type TailOpenerIndex = {
  readonly positions: ReadonlyMap<string, OpenerPositions>;
  readonly trailingBackslashParity: boolean;
  readonly settled: ReadonlyMap<string, SettledOpener>;
  readonly squareFallback: SquareFallbackCache;
};

export type MutableOpenerIndex = {
  positions: Map<string, OpenerPositions>;
  trailingBackslashParity: boolean;
  settled: Map<string, SettledOpener>;
  squareFallback: SquareFallbackCache;
};

export type CloserOpener = { readonly opener: string; readonly sameChar: boolean };

export const CLOSER_OPENERS: ReadonlyMap<string, CloserOpener> = new Map([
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

export const OPENER_CHARS: ReadonlySet<string> = new Set(
  [...CLOSER_OPENERS.values()].map(pair => pair.opener)
);

export function cloneOpenerIndex(index: TailOpenerIndex): MutableOpenerIndex {
  const positions = new Map<string, OpenerPositions>();
  for (const [opener, value] of index.positions) {
    positions.set(opener, { ...value });
  }
  const settled = new Map<string, SettledOpener>();
  for (const [opener, value] of index.settled) {
    settled.set(opener, { ...value });
  }
  return {
    positions,
    trailingBackslashParity: index.trailingBackslashParity,
    settled,
    squareFallback: { ...index.squareFallback },
  };
}

export function updateOpener(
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
  const index: MutableOpenerIndex = {
    positions: new Map(),
    trailingBackslashParity: false,
    settled: new Map(),
    squareFallback: { closerIndex: -1, offset: -1 },
  };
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

type OpenerMatch = {
  readonly offset: number;
  readonly unmatched: boolean;
};

export const MAX_OPENER_LOOKBACK = 256;
export const SQUARE = { openChar: '[', closeChar: ']' };
export const PAREN = { openChar: '(', closeChar: ')' };

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let position = index - 1; position >= 0 && text[position] === '\\'; position -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

export function findMatchingBracketOpen(
  text: string,
  closeIndex: number,
  search: { readonly openChar: string; readonly closeChar: string; readonly minIndex: number }
): OpenerMatch | null {
  const { openChar, closeChar, minIndex } = search;
  let depth = 0;
  let earliestOpen = -1;
  let matched = -1;
  for (let index = closeIndex; index >= minIndex; index -= 1) {
    const char = text[index];
    const escaped = (char === closeChar || char === openChar) && isEscaped(text, index);
    if (!escaped) {
      if (char === closeChar && matched >= 0) {
        // An unescaped closer before the matched opener separates this label
        // from an earlier bracket pair.
        break;
      } else if (char === closeChar) {
        depth += 1;
      } else if (char === openChar && matched >= 0) {
        // Nested openers in the same label all belong to one outer construct,
        // so keep scanning left for the earliest unescaped opener.
        matched = index;
      } else if (char === openChar) {
        depth -= 1;
        if (depth === 0) {
          matched = index;
        } else {
          // An unmatched closer inside a label raises the depth past the outer
          // opener; keeping the leftmost opener lets the caller fall back to it.
          earliestOpen = index;
        }
      }
    }
  }
  if (matched >= 0) {
    return { offset: matched, unmatched: false };
  }
  return earliestOpen >= 0 ? { offset: earliestOpen, unmatched: true } : null;
}

export function hasUnescapedSquareCloserBetween(text: string, start: number, end: number): boolean {
  for (let index = end - 1; index >= start; index -= 1) {
    if (text[index] === ']' && !isEscaped(text, index)) {
      return true;
    }
  }
  return false;
}
