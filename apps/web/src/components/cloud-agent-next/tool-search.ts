import { LinkifyIt } from 'linkify-it';
import { toSafeHttpUrl } from '@/lib/safe-http-url';

const MAX_LINK_LENGTH = Number.MAX_SAFE_INTEGER;
const httpValidator = new LinkifyIt({ urlAuth: true, maxLength: MAX_LINK_LENGTH });
const WHITESPACE_CHAR = /\s/;
const UNICODE_PUNCTUATION = /\p{P}/u;

type SegmentOpener = '[' | '{' | '"' | "'";
type BracketOpener = '[' | '{';
type CloserCharacter = ']' | '}' | '"' | "'";

const OPENER_CLOSER: Record<SegmentOpener, CloserCharacter> = {
  '[': ']',
  '{': '}',
  '"': '"',
  "'": "'",
};

interface SearchContext {
  boundaries: number[];
  closers: Record<CloserCharacter, number[]>;
  segmentClosers: Map<number, number>;
  coveredUntil: number;
}

type OpenerInfo = { valid: true; closePosition: number } | { valid: false; fallback: boolean };

let activeContext: SearchContext | null = null;

function isControlCharacter(char: string): boolean {
  const code = char.charCodeAt(0);
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

function isSchemaBoundaryCharacter(char: string): boolean {
  const code = char.charCodeAt(0);
  return (
    code <= 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

function isWhitespaceOrControlCharacter(char: string): boolean {
  return WHITESPACE_CHAR.test(char) || isControlCharacter(char);
}

function isTextSeparator(char: string): boolean {
  return char === '<' || char === '>' || char === '\uff5c';
}

function isPseudoLetter(char: string | undefined): boolean {
  return (
    char !== undefined &&
    !isSchemaBoundaryCharacter(char) &&
    !isTextSeparator(char) &&
    !UNICODE_PUNCTUATION.test(char)
  );
}

function isCloserCharacter(char: string): char is CloserCharacter {
  return char === ']' || char === '}' || char === '"' || char === "'";
}

function createSearchContext(text: string): SearchContext {
  const context: SearchContext = {
    boundaries: [],
    closers: { ']': [], '}': [], '"': [], "'": [] },
    segmentClosers: new Map(),
    coveredUntil: -1,
  };
  const stacks: Record<BracketOpener, number[]> = { '[': [], '{': [] };

  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (isSchemaBoundaryCharacter(char)) {
      context.boundaries.push(index);
      stacks['['].length = 0;
      stacks['{'].length = 0;
      continue;
    }
    if (isCloserCharacter(char)) context.closers[char].push(index);
    if (char === '[' || char === '{') {
      stacks[char].push(index);
    } else if (char === ']' || char === '}') {
      const opener = char === ']' ? '[' : '{';
      const openPosition = stacks[opener].pop();
      if (openPosition !== undefined) context.segmentClosers.set(openPosition, index);
    }
  }
  return context;
}

function lowerBound(positions: number[], target: number): number {
  let low = 0;
  let high = positions.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (positions[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function nextPosition(positions: number[], start: number): number {
  const index = lowerBound(positions, start);
  return index < positions.length ? positions[index] : -1;
}

function findPathStart(text: string, pos: number): { pathStart: number; end: number } {
  const start = pos + 2;

  const applyParen = (rawChar: string, state: { depth: number }): string => {
    if (rawChar === '(') {
      state.depth += 1;
      return 'x';
    }
    if (rawChar === ')') {
      if (state.depth > 0) {
        state.depth -= 1;
        return 'x';
      }
      return ')';
    }
    return rawChar;
  };

  const canTerminateHost = (index: number, char: string, state: { depth: number }): boolean => {
    if (
      !isSchemaBoundaryCharacter(char) &&
      !isTextSeparator(char) &&
      !UNICODE_PUNCTUATION.test(char)
    ) {
      return false;
    }
    if (char === '-' || char === '_') return false;
    const nextRaw = text[index + 1];
    let next: string | undefined = nextRaw;
    if (nextRaw !== undefined) {
      if (isWhitespaceOrControlCharacter(nextRaw)) next = undefined;
      else next = applyParen(nextRaw, { depth: state.depth });
    }
    if (char === ':' && next !== undefined && next >= '0' && next <= '9') return false;
    if (char === '.' && next === '-') return false;
    if (
      char === '.' &&
      !(next === undefined || isSchemaBoundaryCharacter(next) || UNICODE_PUNCTUATION.test(next))
    ) {
      return false;
    }
    return true;
  };

  const scanHost = (hostStart: number, startDepth: number) => {
    const state = { depth: startDepth };
    let startIndex = hostStart;
    let hostCharacters = 0;
    let labelStarted = false;
    let labelEnded = false;

    if (text[hostStart] === '[') {
      let close = hostStart + 1;
      while (close < text.length && text[close] !== ']') {
        const char = text[close];
        if (
          isWhitespaceOrControlCharacter(char) ||
          char === '/' ||
          char === '?' ||
          char === '#' ||
          char === '['
        ) {
          return { pathStart: -1, end: close, validHost: false };
        }
        close += 1;
      }
      if (close === hostStart + 1 || close >= text.length) {
        return { pathStart: -1, end: close, validHost: false };
      }
      const host = text.slice(hostStart, close + 1);
      if (httpValidator.testSchemaAt(`//${host}/`, 'http:', 0) !== host.length + 3) {
        return { pathStart: -1, end: close + 1, validHost: false };
      }
      startIndex = close + 1;
      hostCharacters = 1;
      labelStarted = true;
      labelEnded = true;
    }

    for (let index = startIndex; index < text.length; index++) {
      const raw = text[index];
      if (isWhitespaceOrControlCharacter(raw)) {
        return { pathStart: -1, end: index, validHost: hostCharacters > 0 && labelEnded };
      }
      const char = applyParen(raw, state);
      if (char === '/' || char === '?' || char === '#') {
        return { pathStart: index, end: index, validHost: hostCharacters > 0 && labelEnded };
      }
      if (char === ':' && hostCharacters > 0 && labelEnded) {
        let portEnd = index + 1;
        while (portEnd < text.length && text[portEnd] >= '0' && text[portEnd] <= '9') {
          portEnd += 1;
        }
        if (portEnd > index + 1) {
          if (portEnd >= text.length) {
            return { pathStart: -1, end: portEnd, validHost: true };
          }
          const afterRaw = text[portEnd];
          if (isWhitespaceOrControlCharacter(afterRaw)) {
            return { pathStart: -1, end: portEnd, validHost: true };
          }
          const afterState = { depth: state.depth };
          const after = applyParen(afterRaw, afterState);
          if (after === '/' || after === '?' || after === '#') {
            return { pathStart: portEnd, end: portEnd, validHost: true };
          }
          return {
            pathStart: -1,
            end: portEnd + 1,
            validHost: canTerminateHost(portEnd, after, state),
          };
        }
        return {
          pathStart: -1,
          end: index + 1,
          validHost: canTerminateHost(index, char, state),
        };
      }
      if (isPseudoLetter(char)) {
        hostCharacters += 1;
        labelStarted = true;
        labelEnded = true;
        continue;
      }
      if (
        char === '.' &&
        hostCharacters > 0 &&
        labelEnded &&
        canTerminateHost(index, char, state)
      ) {
        const nextRaw = text[index + 1];
        if (nextRaw === '/' || nextRaw === '?' || nextRaw === '#') {
          return { pathStart: index + 1, end: index + 1, validHost: true };
        }
        return { pathStart: -1, end: index + 1, validHost: true };
      }
      if (char === '.' && labelStarted && labelEnded) {
        labelStarted = false;
        labelEnded = false;
        continue;
      }
      if (char === '-' && labelStarted) {
        labelEnded = false;
        continue;
      }
      return {
        pathStart: -1,
        end: index + 1,
        validHost: hostCharacters > 0 && labelEnded && canTerminateHost(index, char, state),
      };
    }
    return { pathStart: -1, end: text.length, validHost: hostCharacters > 0 && labelEnded };
  };

  const state = { depth: 0 };
  for (let index = start; index < text.length; index++) {
    const raw = text[index];
    if (isWhitespaceOrControlCharacter(raw)) break;
    const char = applyParen(raw, state);
    if (char === '@') {
      if (index > start) {
        const authHost = scanHost(index + 1, state.depth);
        if (authHost.validHost) return authHost;
      }
      break;
    }
    if (
      char === '/' ||
      char === '?' ||
      char === '#' ||
      char === '[' ||
      char === ']' ||
      char === '(' ||
      char === ')'
    ) {
      break;
    }
  }
  return scanHost(start, 0);
}

function normalizedNextCharacter(text: string, index: number, depth: number): string | undefined {
  if (index >= text.length) return undefined;
  const raw = text[index];
  if (isWhitespaceOrControlCharacter(raw)) return undefined;
  if (raw === '(') return 'x';
  if (raw === ')') return depth > 0 ? 'x' : ')';
  return raw;
}

function findRunEnd(text: string, index: number, char: string): number {
  let runEnd = index + 1;
  while (runEnd < text.length && text[runEnd] === char) runEnd += 1;
  return runEnd;
}

function isApostropheFallback(text: string, index: number, depth: number): boolean {
  const next = normalizedNextCharacter(text, index + 1, depth);
  return next === '-' || isPseudoLetter(next);
}

function getOpenerInfo(
  text: string,
  index: number,
  opener: SegmentOpener,
  context: SearchContext,
  depth: number
): OpenerInfo {
  if (opener === '[' || opener === '{') {
    const closePosition = context.segmentClosers.get(index);
    return closePosition === undefined
      ? { valid: false, fallback: false }
      : { valid: true, closePosition };
  }

  const closer = OPENER_CLOSER[opener];
  const boundaryPosition = nextPosition(context.boundaries, index + 1);
  const nextCloser = nextPosition(context.closers[closer], index + 1);
  const closePosition =
    nextCloser !== -1 && (boundaryPosition === -1 || nextCloser < boundaryPosition)
      ? nextCloser
      : undefined;

  if (closePosition === undefined) {
    if (opener === "'") {
      return {
        valid: false,
        fallback: isApostropheFallback(text, index, depth),
      };
    }
    return { valid: false, fallback: false };
  }
  if (closePosition === index + 1) {
    return {
      valid: false,
      fallback: opener === "'" && isApostropheFallback(text, index, depth),
    };
  }
  return { valid: true, closePosition };
}

function isDotAllowed(text: string, index: number, depth: number, runEnd: number): boolean {
  const next = normalizedNextCharacter(text, index + 1, depth);
  if (next === undefined) return false;
  if (next === '.') {
    const following = normalizedNextCharacter(text, runEnd, depth);
    return following !== undefined && /[a-zA-Z0-9%/&]/.test(following);
  }
  return !isSchemaBoundaryCharacter(next);
}

function isPunctuationAllowed(
  text: string,
  index: number,
  char: string,
  depth: number,
  runEnd: number
): boolean {
  switch (char) {
    case '.':
      return isDotAllowed(text, index, depth, runEnd);
    case '-':
      return true;
    case ',':
    case ';': {
      const next = normalizedNextCharacter(text, index + 1, depth);
      return next !== undefined && !isSchemaBoundaryCharacter(next);
    }
    case '!': {
      const next = normalizedNextCharacter(text, runEnd, depth);
      return next !== undefined && !isSchemaBoundaryCharacter(next);
    }
    case '?': {
      const next = normalizedNextCharacter(text, index + 1, depth);
      return next !== undefined && next !== '?' && !isSchemaBoundaryCharacter(next);
    }
    default:
      return false;
  }
}

function isGenericPathCharacter(char: string): boolean {
  if (isWhitespaceOrControlCharacter(char) || isTextSeparator(char)) {
    return false;
  }
  return !'()[]{}.,"\'?!-;'.includes(char);
}

function walkPath(text: string, pos: number, context: SearchContext): string {
  const { pathStart, end: hostEnd } = findPathStart(text, pos);
  let depth = 0;
  let normalized = '';

  const appendCharacter = (
    rawChar: string,
    index: number,
    activeSegment: { opener: SegmentOpener; closePosition: number } | null
  ): string => {
    let char = rawChar;
    if (activeSegment === null) {
      if (char === '(') {
        depth += 1;
        char = 'x';
      } else if (char === ')') {
        if (depth > 0) {
          depth -= 1;
          char = 'x';
        }
      }
    }
    if (activeSegment !== null && index !== activeSegment.closePosition) {
      if (
        (activeSegment.opener === '[' && (rawChar === '[' || rawChar === ']')) ||
        (activeSegment.opener === '{' && (rawChar === '{' || rawChar === '}'))
      ) {
        char = 'x';
      }
    }
    normalized = `${normalized}${char}`;
    return char;
  };

  if (pathStart === -1) {
    const end = Math.min(hostEnd, text.length);
    for (let index = pos; index < end; index++) appendCharacter(text[index], index, null);
    return normalized;
  }

  for (let index = pos; index < pathStart; index++) {
    appendCharacter(text[index], index, null);
  }

  const firstPathCharacter = text[pathStart];
  if (pathStart >= text.length || isWhitespaceOrControlCharacter(firstPathCharacter)) {
    return normalized;
  }
  const authorityLength = httpValidator.testSchemaAt(normalized, 'http:', 0);
  if (authorityLength < normalized.length) {
    return normalized;
  }
  appendCharacter(firstPathCharacter, pathStart, null);

  let index = pathStart + 1;
  let activeSegment: { opener: SegmentOpener; closePosition: number } | null = null;

  while (index < text.length) {
    const rawChar = text[index];
    if (isWhitespaceOrControlCharacter(rawChar)) break;

    if (activeSegment !== null) {
      const closesSegment = index === activeSegment.closePosition;
      appendCharacter(rawChar, index, activeSegment);
      if (closesSegment) activeSegment = null;
      index += 1;
      continue;
    }

    const char = appendCharacter(rawChar, index, null);

    if (char === '[' || char === '{' || char === '"' || char === "'") {
      const info = getOpenerInfo(text, index, char, context, depth);
      if (info.valid) {
        activeSegment = { opener: char, closePosition: info.closePosition };
        index += 1;
        continue;
      }
      if (info.fallback) {
        index += 1;
        continue;
      }
      index += 1;
      break;
    }

    if (char === ']' || char === '}' || char === ')') {
      index += 1;
      break;
    }

    if (
      char === '.' ||
      char === '-' ||
      char === ',' ||
      char === ';' ||
      char === '!' ||
      char === '?'
    ) {
      const runEnd = char === '.' || char === '!' ? findRunEnd(text, index, char) : index + 1;
      if (!isPunctuationAllowed(text, index, char, depth, runEnd)) {
        index += 1;
        break;
      }
      // Linkify-it 6 bounds punctuation runs in its path regex; walkPath has
      // already validated this run, so mask it for the length validator.
      const runLength = runEnd - index;
      normalized = `${normalized}${'x'.repeat(runLength - 1)}`;
      index = runEnd;
      continue;
    }

    if (!isGenericPathCharacter(char)) {
      index += 1;
      break;
    }
    index += 1;
  }
  return normalized;
}

function trimTrailingPunctuation(url: string): string {
  let end = url.length;
  while (end > 0) {
    const code = url.charCodeAt(end - 1);
    if (code === 46 || code === 44 || code === 59 || code === 58 || code === 33 || code === 63) {
      end--;
      continue;
    }
    break;
  }
  return end === url.length ? url : url.slice(0, end);
}

const httpSchema = {
  validate(text: string, pos: number) {
    const context = activeContext ?? createSearchContext(text);
    const urlStart = text[pos - 2]?.toLowerCase() === 's' ? pos - 6 : pos - 5;
    if (urlStart < context.coveredUntil) return 0;

    const normalized = walkPath(text, pos, context);
    const length = httpValidator.testSchemaAt(normalized, 'http:', 0);
    const matchEnd = pos + length;
    if (length > 0 && matchEnd > context.coveredUntil) {
      context.coveredUntil = matchEnd;
    }
    return length;
  },
};

const linkify = new LinkifyIt({
  fuzzyLink: false,
  fuzzyEmail: false,
  fuzzyIP: false,
  urlAuth: true,
  maxLength: MAX_LINK_LENGTH,
})
  .add('ftp:', null)
  .add('mailto:', null)
  .add('//', null)
  .add('http:', httpSchema)
  .add('https:', httpSchema);

export function extractSearchUrls(output?: string): string[] {
  if (!output) return [];
  const text = output.replaceAll('`', ' ');
  const context = createSearchContext(text);
  activeContext = context;
  try {
    const urls = new Set<string>();
    for (const match of linkify.match(text) ?? []) {
      const url = toSafeHttpUrl(trimTrailingPunctuation(match.url));
      if (url) urls.add(url);
    }
    return [...urls];
  } finally {
    activeContext = null;
  }
}
