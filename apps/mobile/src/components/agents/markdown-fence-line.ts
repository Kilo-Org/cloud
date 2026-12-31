/** The scanner state committed through the last newline of a previous value. */
export type FenceOpenState = {
  fenceChar: string;
  fenceLength: number;
  language: string | null;
  code: string;
  hasLines: boolean;
};

export type OpeningFence = { fenceChar: string; fenceLength: number; language: string | null };

type PartialStage = 'leading' | 'fence' | 'after' | 'invalid';

/**
 * Incrementally maintained state for the mutable trailing line. Only the
 * characters appended since the last publish are fed to it, and `text` is the
 * line without its pending trailing `\r` (the CRLF suffix that the line may
 * lose if another character arrives).
 */
export type PartialLineState = {
  text: string;
  pendingCR: boolean;
  stage: PartialStage;
  leadingSpaces: number;
  fenceChar: string | null;
  fenceLength: number;
  infoHasBacktick: boolean;
  closingTrailingValid: boolean;
  tokenStarted: boolean;
  tokenEnded: boolean;
  token: string;
};

const LINE_TERMINATORS = new Set(['\r', '\n', '\u2028', '\u2029']);
const WHITESPACE = /\s/;

export function emptyPartialLine(): PartialLineState {
  return {
    text: '',
    pendingCR: false,
    stage: 'leading',
    leadingSpaces: 0,
    fenceChar: null,
    fenceLength: 0,
    infoHasBacktick: false,
    closingTrailingValid: true,
    tokenStarted: false,
    tokenEnded: false,
    token: '',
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
    partial.token += chars.slice(tokenStart, end);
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
  partial.text = hadPendingCR ? `${partial.text}\r${content}` : partial.text + content;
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
    language: partial.tokenStarted ? partial.token : null,
  };
}

export function rawLineOfPartial(partial: PartialLineState): string {
  return partial.pendingCR ? `${partial.text}\r` : partial.text;
}
