type ReasoningPart = { time?: { start: number; end?: number } };
function stripHtmlComments(value: string): string {
  let opener = value.indexOf('<!--');
  if (opener === -1) return value;
  const parts: string[] = [];
  let copiedUntil = 0;
  while (opener !== -1) {
    const closer = value.indexOf('-->', opener + 4);
    if (closer === -1) break;
    parts.push(value.slice(copiedUntil, opener));
    copiedUntil = closer + 3;
    opener = value.indexOf('<!--', copiedUntil);
  }
  if (parts.length === 0) return value;
  parts.push(value.slice(copiedUntil));
  return parts.join('');
}

function formatReasoningDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3600000) return `${Math.floor(ms / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`;
  if (ms < 86400000) return `${Math.floor(ms / 3600000)}h ${Math.floor((ms % 3600000) / 60000)}m`;
  return `${Math.floor(ms / 86400000)}d ${Math.floor((ms % 86400000) / 3600000)}h`;
}

export function getReasoningHeader(
  title: string | undefined,
  time: ReasoningPart['time'] | undefined,
  streaming: boolean
): string {
  const label = streaming ? 'Thinking' : 'Thought';
  const duration =
    !streaming && time?.end !== undefined
      ? formatReasoningDuration(Math.max(0, time.end - time.start))
      : undefined;
  const detail = [title, duration].filter(Boolean).join(' · ');
  return detail ? `${label}: ${detail}` : label;
}

type ReasoningPresentation = {
  title?: string;
  body: string;
};

export type ReasoningSummary = {
  title?: string;
  hasBody: boolean;
};

export const REASONING_CACHE_MAX_ENTRIES = 128;
export const REASONING_CACHE_MAX_CHARS = 1_000_000;
export const REASONING_CACHE_TTL_MS = 30_000;

type ReasoningCacheEntry = {
  chars: number;
  expiresAt: number;
  presentation?: ReasoningPresentation;
  summary?: ReasoningSummary;
};

const reasoningCache = new Map<string, ReasoningCacheEntry>();
let reasoningCacheChars = 0;

export function clearReasoningPresentationCache(): void {
  reasoningCache.clear();
  reasoningCacheChars = 0;
}

function getCachedReasoningEntry(text: string, now: number): ReasoningCacheEntry | undefined {
  const entry = reasoningCache.get(text);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    reasoningCache.delete(text);
    reasoningCacheChars -= entry.chars;
    return undefined;
  }
  reasoningCache.delete(text);
  reasoningCache.set(text, entry);
  return entry;
}

function storeCachedReasoningEntry(
  text: string,
  now: number,
  patch: Pick<ReasoningCacheEntry, 'presentation' | 'summary'>
): void {
  const chars = text.length;
  if (chars > REASONING_CACHE_MAX_CHARS) return;

  let entry = reasoningCache.get(text);
  if (entry && entry.expiresAt <= now) {
    reasoningCache.delete(text);
    reasoningCacheChars -= entry.chars;
    entry = undefined;
  }
  if (entry) {
    reasoningCache.delete(text);
    entry.expiresAt = now + REASONING_CACHE_TTL_MS;
    Object.assign(entry, patch);
    reasoningCache.set(text, entry);
    return;
  }

  while (
    reasoningCache.size >= REASONING_CACHE_MAX_ENTRIES ||
    reasoningCacheChars + chars > REASONING_CACHE_MAX_CHARS
  ) {
    const oldestKey = reasoningCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = reasoningCache.get(oldestKey);
    reasoningCache.delete(oldestKey);
    if (oldest) reasoningCacheChars -= oldest.chars;
  }

  reasoningCache.set(text, {
    chars,
    expiresAt: now + REASONING_CACHE_TTL_MS,
    ...patch,
  });
  reasoningCacheChars += chars;
}

function stripInlineCodeMarkers(value: string): string {
  let result = '';
  let cursor = 0;
  while (cursor < value.length) {
    const open = value.indexOf('`', cursor);
    if (open === -1) {
      result += value.slice(cursor);
      break;
    }
    const close = value.indexOf('`', open + 1);
    if (close === -1) {
      result += value.slice(cursor);
      break;
    }
    if (close === open + 1) {
      result += value.slice(cursor, open + 1);
      cursor = open + 1;
      continue;
    }
    result += value.slice(cursor, open) + value.slice(open + 1, close);
    cursor = close + 1;
  }
  return result;
}

function stripMarkdownLinks(value: string): string {
  let result = '';
  let cursor = 0;
  while (cursor < value.length) {
    const open = value.indexOf('[', cursor);
    if (open === -1) {
      result += value.slice(cursor);
      break;
    }
    const close = value.indexOf(']', open + 1);
    if (close === -1) {
      result += value.slice(cursor);
      break;
    }
    if (close === open + 1 || value.charCodeAt(close + 1) !== 40) {
      result += value.slice(cursor, close + 1);
      cursor = close + 1;
      continue;
    }
    const paren = value.indexOf(')', close + 2);
    if (paren === -1) {
      result += value.slice(cursor);
      break;
    }
    if (paren === close + 2) {
      result += value.slice(cursor, close + 1);
      cursor = close + 1;
      continue;
    }
    result += value.slice(cursor, open) + value.slice(open + 1, close);
    cursor = paren + 1;
  }
  return result;
}

function stripAngleSegments(value: string): string {
  let result = '';
  let cursor = 0;
  while (cursor < value.length) {
    const open = value.indexOf('<', cursor);
    if (open === -1) {
      result += value.slice(cursor);
      break;
    }
    const close = value.indexOf('>', open + 1);
    if (close === -1) {
      result += value.slice(cursor);
      break;
    }
    if (close === open + 1) {
      result += value.slice(cursor, open + 1);
      cursor = open + 1;
      continue;
    }
    result += value.slice(cursor, open) + ' ';
    cursor = close + 1;
  }
  return result;
}

function normalizeTitleText(value: string): string {
  const parts: string[] = [];
  let hasOutput = false;
  let pendingSpace = false;
  let runStart = -1;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 42 || code === 95 || code === 126) {
      if (runStart !== -1) {
        parts.push(value.slice(runStart, index));
        runStart = -1;
      }
      continue;
    }
    if (isWhitespaceCode(code)) {
      if (runStart !== -1) {
        parts.push(value.slice(runStart, index));
        runStart = -1;
      }
      if (hasOutput) pendingSpace = true;
      continue;
    }
    if (runStart === -1) {
      if (pendingSpace) {
        parts.push(' ');
        pendingSpace = false;
      }
      runStart = index;
    }
    hasOutput = true;
  }
  if (runStart !== -1) parts.push(value.slice(runStart));
  return parts.join('');
}

function plainTitle(value: string): string {
  return normalizeTitleText(stripAngleSegments(stripMarkdownLinks(stripInlineCodeMarkers(value))));
}

function visibleBody(value: string): string {
  if (!value.includes('<')) return value.trim() ? value : '';
  const withoutComments = stripHtmlComments(value);
  const openComment = withoutComments.indexOf('<!--');
  if (openComment === -1) return withoutComments.trim() ? value : '';
  const body = `${withoutComments.slice(0, openComment)}${withoutComments.slice(openComment + 4)}`;
  return body.trim() ? body.trimStart() : '';
}

function leadingHeading(
  text: string,
  expression: RegExp,
  group = 1
): ReasoningPresentation | undefined {
  const match = text.match(expression);
  const value = match?.[group];
  if (!match || !value) return undefined;
  const title = plainTitle(value);
  if (!title) return undefined;
  return { title, body: visibleBody(text.slice(match[0].length).trimStart()) };
}

const SETEXT_HEADING = /^([^\n]+)\n(?:=+|-+)[ \t]*(?:\n|$)/;
const BOLD_HEADING = /^(\*\*|__)([^\n]+?)\1[ \t]*(?:\n|$)/;

function normalizeReasoningText(text: string): string {
  let normalized = text;
  if (normalized.includes('[REDACTED]')) normalized = normalized.replaceAll('[REDACTED]', '');
  if (normalized.includes('\r')) normalized = normalized.replace(/\r\n?/g, '\n');
  return normalized.trim();
}

export function getReasoningPresentation(text: string): ReasoningPresentation {
  const now = Date.now();
  const cached = getCachedReasoningEntry(text, now);
  if (cached?.presentation) return cached.presentation;

  const normalized = normalizeReasoningText(text);
  const htmlHeading = readHtmlHeading(normalized, 0);
  const atxHeading = readAtxHeading(normalized);
  const presentation = (htmlHeading
    ? {
        title: htmlHeading.title,
        body: visibleBody(normalized.slice(htmlHeading.length).trimStart()),
      }
    : undefined) ??
    (atxHeading
      ? {
          title: atxHeading.title,
          body: visibleBody(normalized.slice(atxHeading.length).trimStart()),
        }
      : undefined) ??
    leadingHeading(normalized, SETEXT_HEADING) ??
    leadingHeading(normalized, BOLD_HEADING, 2) ?? {
      body: visibleBody(normalized),
    };

  const summary = cached?.summary ?? {
    title: presentation.title,
    hasBody: presentation.body.length > 0,
  };
  storeCachedReasoningEntry(text, now, { presentation, summary });
  return presentation;
}

const REDACTED_MARKER = '[REDACTED]';

function isWhitespaceCode(code: number): boolean {
  return (
    (code >= 9 && code <= 13) ||
    code === 32 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

class NormalizedCursor {
  private readonly raw: string;
  private readonly end: number;
  position: number;

  constructor(raw: string, position = 0) {
    this.raw = raw;
    this.position = position;
    let end = raw.length;
    while (end > 0) {
      if (
        end >= REDACTED_MARKER.length &&
        raw.startsWith(REDACTED_MARKER, end - REDACTED_MARKER.length)
      ) {
        end -= REDACTED_MARKER.length;
        continue;
      }
      if (!isWhitespace(raw[end - 1])) break;
      end--;
    }
    this.end = end;
  }

  private skipRedacted(): void {
    while (
      this.position + REDACTED_MARKER.length <= this.end &&
      this.raw.charCodeAt(this.position) === 91 &&
      this.raw.startsWith(REDACTED_MARKER, this.position)
    ) {
      this.position += REDACTED_MARKER.length;
    }
  }

  peek(): string | undefined {
    this.skipRedacted();
    if (this.position >= this.end) return undefined;
    return this.raw.charCodeAt(this.position) === 13 ? '\n' : this.raw[this.position];
  }

  advance(): string | undefined {
    this.skipRedacted();
    if (this.position >= this.end) return undefined;
    if (this.raw.charCodeAt(this.position) === 13) {
      this.position++;
      this.skipRedacted();
      if (this.position < this.end && this.raw.charCodeAt(this.position) === 10) {
        this.position++;
      }
      return '\n';
    }
    return this.raw[this.position++];
  }

  peekAt(offset: number): string | undefined {
    const saved = this.position;
    let result: string | undefined;
    for (let index = 0; index <= offset; index++) {
      if (index === offset) {
        result = this.peek();
        break;
      }
      if (this.advance() === undefined) break;
    }
    this.position = saved;
    return result;
  }

  advanceBy(count: number): void {
    for (let index = 0; index < count; index++) {
      if (this.advance() === undefined) return;
    }
  }
}

function isWhitespace(value: string | undefined): boolean {
  return value !== undefined && value.length === 1 && isWhitespaceCode(value.charCodeAt(0));
}

function skipLeadingWhitespace(cursor: NormalizedCursor): void {
  while (isWhitespace(cursor.peek())) cursor.advance();
}

function readLine(cursor: NormalizedCursor): { text: string; endedWithNewline: boolean } {
  let text = '';
  let ch = cursor.peek();
  while (ch !== undefined && ch !== '\n') {
    text += cursor.advance() ?? '';
    ch = cursor.peek();
  }
  if (ch === '\n') {
    cursor.advance();
    return { text, endedWithNewline: true };
  }
  return { text, endedWithNewline: false };
}

function hasVisibleBody(cursor: NormalizedCursor): boolean {
  let pending = '';
  let openerFound = false;
  const feed = (ch: string): boolean => {
    if (openerFound) return !isWhitespace(ch);
    const combined = pending + ch;
    const opener = combined.indexOf('<!--');
    if (opener !== -1) {
      for (let index = 0; index < opener; index++) {
        if (!isWhitespace(combined[index])) return true;
      }
      openerFound = true;
      pending = '';
      for (let index = opener + 4; index < combined.length; index++) {
        if (!isWhitespace(combined[index])) return true;
      }
      return false;
    }
    let keep = 0;
    if (combined.endsWith('<!-')) keep = 3;
    else if (combined.endsWith('<!')) keep = 2;
    else if (combined.endsWith('<')) keep = 1;
    const finalizedEnd = combined.length - keep;
    for (let index = 0; index < finalizedEnd; index++) {
      if (!isWhitespace(combined[index])) return true;
    }
    pending = combined.slice(finalizedEnd);
    return false;
  };

  let commentsActive = true;
  for (;;) {
    const ch = cursor.peek();
    if (ch === undefined) return openerFound ? false : pending.length > 0;
    if (
      commentsActive &&
      ch === '<' &&
      cursor.peekAt(1) === '!' &&
      cursor.peekAt(2) === '-' &&
      cursor.peekAt(3) === '-'
    ) {
      const openerPosition = cursor.position;
      cursor.advanceBy(4);
      let closerFound = false;
      for (;;) {
        const inner = cursor.peek();
        if (inner === undefined) break;
        if (inner === '-' && cursor.peekAt(1) === '-' && cursor.peekAt(2) === '>') {
          cursor.advanceBy(3);
          closerFound = true;
          break;
        }
        cursor.advance();
      }
      if (closerFound) continue;
      cursor.position = openerPosition;
      commentsActive = false;
    }
    const next = cursor.advance();
    if (next !== undefined && feed(next)) return true;
  }
}

function readHtmlHeading(
  text: string,
  startPosition: number
): { title: string; length: number } | undefined {
  const cursor = new NormalizedCursor(text, startPosition);
  if (cursor.peek() !== '<') return undefined;
  const tag = cursor.peekAt(1);
  if (tag !== 'h' && tag !== 'H') return undefined;
  const level = cursor.peekAt(2);
  if (!level || level < '1' || level > '6') return undefined;
  const afterLevel = cursor.peekAt(3);
  if (afterLevel !== '>' && !isWhitespace(afterLevel)) return undefined;

  cursor.advance();
  cursor.advance();
  cursor.advance();
  let length = 3;
  let ch = cursor.peek();
  while (ch !== undefined && ch !== '>') {
    cursor.advance();
    length++;
    ch = cursor.peek();
  }
  if (ch !== '>') return undefined;
  cursor.advance();
  length++;

  const content: string[] = [];
  for (;;) {
    const next = cursor.peek();
    if (next === undefined) return undefined;
    cursor.advance();
    length++;
    content.push(next);
    const end = content.length;
    if (
      end >= 5 &&
      content[end - 5] === '<' &&
      content[end - 4] === '/' &&
      (content[end - 3] === 'h' || content[end - 3] === 'H') &&
      content[end - 2] === level &&
      content[end - 1] === '>'
    ) {
      const value = content.slice(0, end - 5).join('');
      let nextChar = cursor.peek();
      while (nextChar === ' ' || nextChar === '\t') {
        cursor.advance();
        length++;
        nextChar = cursor.peek();
      }
      if (nextChar === '\n') {
        cursor.advance();
        length++;
      }
      const title = value ? plainTitle(value) : '';
      if (!title) return undefined;
      return { title, length };
    }
  }
}

function setextUnderlineMatches(cursor: NormalizedCursor): boolean {
  const marker = cursor.peek();
  if (marker !== '=' && marker !== '-') return false;
  while (cursor.peek() === marker) cursor.advance();
  while (cursor.peek() === ' ' || cursor.peek() === '\t') cursor.advance();
  const next = cursor.peek();
  return next === undefined || next === '\n';
}

function isSpaceOrTab(code: number): boolean {
  return code === 32 || code === 9;
}

function readAtxHeading(text: string): { title: string; length: number } | undefined {
  let position = 0;
  let hashes = 0;
  while (hashes < 6 && text.charCodeAt(position) === 35) {
    position++;
    hashes++;
  }
  if (hashes === 0 || text.charCodeAt(position) === 35) return undefined;
  const whitespaceStart = position;
  while (position < text.length && isSpaceOrTab(text.charCodeAt(position))) position++;
  if (position === whitespaceStart) return undefined;
  const newline = text.indexOf('\n', position);
  const lineEnd = newline === -1 ? text.length : newline;
  const rest = text.slice(position, lineEnd);
  if (!rest) return undefined;

  let hashEnd = rest.length;
  while (hashEnd > 0 && isSpaceOrTab(rest.charCodeAt(hashEnd - 1))) hashEnd--;
  let hashStart = hashEnd;
  while (hashStart > 0 && rest.charCodeAt(hashStart - 1) === 35) hashStart--;
  let captureEnd = rest.length;
  if (hashStart < hashEnd && hashStart > 0 && isSpaceOrTab(rest.charCodeAt(hashStart - 1))) {
    let suffixStart = hashStart - 1;
    while (suffixStart > 0 && isSpaceOrTab(rest.charCodeAt(suffixStart - 1))) suffixStart--;
    if (suffixStart > 0) captureEnd = suffixStart;
  }
  const title = plainTitle(rest.slice(0, captureEnd));
  if (!title) return undefined;
  return {
    title,
    length: lineEnd + (lineEnd < text.length ? 1 : 0),
  };
}

function readLeadingHeading(
  text: string,
  startPosition: number
): { title: string; length: number } | undefined {
  const start = new NormalizedCursor(text, startPosition);

  // HTML heading: may span multiple lines, so scan incrementally once.
  const htmlHeading = readHtmlHeading(text, startPosition);
  if (htmlHeading) return htmlHeading;

  const first = start.peek();
  const isAtxPrefix = first === '#';
  const isBoldPrefix =
    (first === '*' && start.peekAt(1) === '*') || (first === '_' && start.peekAt(1) === '_');

  if (isAtxPrefix) {
    const cursor = new NormalizedCursor(text, startPosition);
    const line = readLine(cursor);
    const candidate = line.text + (line.endedWithNewline ? '\n' : '');
    const heading = readAtxHeading(candidate);
    if (heading) return heading;
  }

  // Setext headings start with any non-empty line, followed by an underline line.
  {
    const cursor = new NormalizedCursor(text, startPosition);
    let firstLineLength = 0;
    let ch = cursor.peek();
    if (text.indexOf('\n', startPosition) !== -1 || text.indexOf('\r', startPosition) !== -1) {
      while (ch !== undefined && ch !== '\n') {
        firstLineLength++;
        cursor.advance();
        ch = cursor.peek();
      }
    }
    if (ch === '\n' && firstLineLength > 0) {
      cursor.advance();
      if (setextUnderlineMatches(cursor)) {
        const lineCursor = new NormalizedCursor(text, startPosition);
        const firstLine = readLine(lineCursor);
        const secondLine = readLine(lineCursor);
        const candidate =
          firstLine.text + '\n' + secondLine.text + (secondLine.endedWithNewline ? '\n' : '');
        const match = SETEXT_HEADING.exec(candidate);
        if (match?.[1]) {
          const title = plainTitle(match[1]);
          if (title) return { title, length: match[0].length };
        }
      }
    }
  }

  if (isBoldPrefix) {
    const cursor = new NormalizedCursor(text, startPosition);
    const line = readLine(cursor);
    const candidate = line.text + (line.endedWithNewline ? '\n' : '');
    const match = BOLD_HEADING.exec(candidate);
    if (match?.[2]) {
      const title = plainTitle(match[2]);
      if (title) return { title, length: match[0].length };
    }
  }

  return undefined;
}

function computeReasoningSummary(text: string): ReasoningSummary {
  const cursor = new NormalizedCursor(text);
  skipLeadingWhitespace(cursor);
  const startPosition = cursor.position;
  const heading = readLeadingHeading(text, startPosition);
  if (heading) {
    const bodyCursor = new NormalizedCursor(text, startPosition);
    bodyCursor.advanceBy(heading.length);
    skipLeadingWhitespace(bodyCursor);
    return { title: heading.title, hasBody: hasVisibleBody(bodyCursor) };
  }
  return { title: undefined, hasBody: hasVisibleBody(cursor) };
}

export function getReasoningSummary(text: string): ReasoningSummary {
  const now = Date.now();
  const cached = getCachedReasoningEntry(text, now);
  if (cached?.summary) return cached.summary;
  if (cached?.presentation) {
    const summary = {
      title: cached.presentation.title,
      hasBody: cached.presentation.body.length > 0,
    };
    storeCachedReasoningEntry(text, now, { summary });
    return summary;
  }

  const summary = computeReasoningSummary(text);
  storeCachedReasoningEntry(text, now, { summary });
  return summary;
}
