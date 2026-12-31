/** The scanner state committed through the last newline of a previous value. */
export type FenceOpenState = {
  fenceChar: string;
  fenceLength: number;
  language: string | null;
  codeChunks: TextChunk | null;
  hasLines: boolean;
};

export type OpeningFence = { fenceChar: string; fenceLength: number; language: string | null };

type PartialStage = 'leading' | 'fence' | 'after' | 'invalid';

/** An immutable chunk chain so appends share structure with older snapshots. */
export type TextChunk = { text: string; prev: TextChunk | null };

/**
 * Incrementally maintained state for the mutable trailing line. Only the
 * characters appended since the last publish are fed to it, and the line text
 * is kept as a chunk chain so an append never copies the accumulated line on a
 * runtime that copies strings on `+`. `textChunks` is the line without its
 * pending trailing `\r` (the CRLF suffix that the line may lose if another
 * character arrives).
 */
export type PartialLineState = {
  textChunks: TextChunk | null;
  pendingCR: boolean;
  stage: PartialStage;
  leadingSpaces: number;
  fenceChar: string | null;
  fenceLength: number;
  infoHasBacktick: boolean;
  closingTrailingValid: boolean;
  tokenStarted: boolean;
  tokenEnded: boolean;
  tokenChunks: TextChunk | null;
};

const LINE_TERMINATORS = new Set(['\r', '\n', '\u2028', '\u2029']);
const WHITESPACE = /\s/;

/** Prepends a chunk to an immutable chunk chain in O(1). */
export function pushChunk(head: TextChunk | null, chunk: string): TextChunk | null {
  if (chunk.length === 0) {
    return head;
  }
  return { text: chunk, prev: head };
}

function appendChunksInOrder(parts: string[], head: TextChunk | null): void {
  const reversed: string[] = [];
  let node: TextChunk | null = head;
  while (node !== null) {
    reversed.push(node.text);
    node = node.prev;
  }
  for (let index = reversed.length - 1; index >= 0; index -= 1) {
    const text = reversed[index];
    if (text !== undefined) {
      parts.push(text);
    }
  }
}

export function joinChunks(head: TextChunk | null, suffix = ''): string {
  if (head === null) {
    return suffix;
  }
  if (head.prev === null && suffix.length === 0) {
    return head.text;
  }
  const parts: string[] = [];
  appendChunksInOrder(parts, head);
  if (suffix.length > 0) {
    parts.push(suffix);
  }
  return parts.length === 1 && parts[0] !== undefined ? parts[0] : parts.join('');
}

/** Joins two chunk chains with an optional bridge in one pass. */
export function joinChunkSegments(
  head: TextChunk | null,
  bridge: string,
  tail: TextChunk | null
): string {
  if (tail === null) {
    return joinChunks(head, bridge);
  }
  const parts: string[] = [];
  appendChunksInOrder(parts, head);
  if (bridge.length > 0) {
    parts.push(bridge);
  }
  appendChunksInOrder(parts, tail);
  return parts.length === 1 && parts[0] !== undefined ? parts[0] : parts.join('');
}

export function emptyPartialLine(): PartialLineState {
  return {
    textChunks: null,
    pendingCR: false,
    stage: 'leading',
    leadingSpaces: 0,
    fenceChar: null,
    fenceLength: 0,
    infoHasBacktick: false,
    closingTrailingValid: true,
    tokenStarted: false,
    tokenEnded: false,
    tokenChunks: null,
  };
}

function feedLineChars(partial: PartialLineState, chars: string): void {
  if (partial.stage === 'invalid') {
    return;
  }
  let tokenStart = -1;
  const flushToken = (end: number) => {
    if (tokenStart === -1) {
      return;
    }
    const chunk = tokenStart === 0 && end === chars.length ? chars : chars.slice(tokenStart, end);
    partial.tokenChunks = pushChunk(partial.tokenChunks, chunk);
    tokenStart = -1;
  };

  for (let index = 0; index < chars.length; index += 1) {
    const ch = chars[index] ?? '';
    let consumed = false;
    if (partial.stage === 'leading') {
      consumed = true;
      if (ch === ' ') {
        partial.leadingSpaces += 1;
        if (partial.leadingSpaces > 3) {
          partial.stage = 'invalid';
          break;
        }
      } else if (ch === '`' || ch === '~') {
        partial.stage = 'fence';
        partial.fenceChar = ch;
        partial.fenceLength = 1;
      } else {
        partial.stage = 'invalid';
        break;
      }
    }
    if (!consumed && partial.stage === 'fence') {
      if (ch === partial.fenceChar) {
        partial.fenceLength += 1;
        consumed = true;
      } else if (partial.fenceLength < 3) {
        partial.stage = 'invalid';
        break;
      } else {
        partial.stage = 'after';
      }
    }
    if (!consumed && partial.stage === 'after') {
      if (LINE_TERMINATORS.has(ch)) {
        flushToken(index);
        partial.stage = 'invalid';
        break;
      }
      if (ch === '`') {
        partial.infoHasBacktick = true;
      }
      if (partial.closingTrailingValid && ch !== ' ' && ch !== '\t') {
        partial.closingTrailingValid = false;
      }
      if (!partial.tokenStarted && !WHITESPACE.test(ch)) {
        partial.tokenStarted = true;
        tokenStart = index;
      }
      if (partial.tokenStarted && !partial.tokenEnded) {
        if (WHITESPACE.test(ch)) {
          flushToken(index);
          partial.tokenEnded = true;
        } else if (tokenStart === -1) {
          tokenStart = index;
        }
      }
    }
  }
  flushToken(chars.length);
}

export function appendToPartialLine(partial: PartialLineState, chunk: string): void {
  if (chunk.length === 0) {
    return;
  }
  const hadPendingCR = partial.pendingCR;
  const endsWithCR = chunk.endsWith('\r');
  const content = endsWithCR ? chunk.slice(0, -1) : chunk;
  if (hadPendingCR) {
    partial.textChunks = pushChunk(partial.textChunks, '\r');
  }
  partial.textChunks = pushChunk(partial.textChunks, content);
  partial.pendingCR = endsWithCR;
  if (hadPendingCR) {
    feedLineChars(partial, '\r');
  }
  feedLineChars(partial, content);
}

export function partialClosesFence(partial: PartialLineState, open: FenceOpenState): boolean {
  return (
    partial.stage !== 'invalid' &&
    partial.fenceLength >= 3 &&
    partial.fenceLength >= open.fenceLength &&
    partial.fenceChar === open.fenceChar &&
    partial.closingTrailingValid
  );
}

export function partialOpeningFence(partial: PartialLineState): OpeningFence | null {
  if (
    partial.stage === 'invalid' ||
    partial.leadingSpaces !== 0 ||
    partial.fenceLength < 3 ||
    partial.fenceChar === null ||
    (partial.fenceChar === '`' && partial.infoHasBacktick)
  ) {
    return null;
  }
  return {
    fenceChar: partial.fenceChar,
    fenceLength: partial.fenceLength,
    language: partial.tokenStarted ? joinChunks(partial.tokenChunks) : null,
  };
}

/** The trailing line without its pending carriage return. */
export function partialLineText(partial: PartialLineState): string {
  return joinChunks(partial.textChunks);
}

export function rawLineOfPartial(partial: PartialLineState): string {
  return joinChunks(partial.textChunks, partial.pendingCR ? '\r' : '');
}
