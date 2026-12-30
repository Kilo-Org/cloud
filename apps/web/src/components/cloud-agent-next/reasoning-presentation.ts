type ReasoningPart = { time?: { start: number; end?: number } };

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

export type ReasoningView = {
  presentation: ReasoningPresentation;
  summary: ReasoningSummary;
};

export const REASONING_CACHE_MAX_ENTRIES = 128;
export const REASONING_CACHE_MAX_CHARS = 1_000_000;
export const REASONING_CACHE_TTL_MS = 30_000;

const REASONING_STREAM_SLOT_MAX_ENTRIES = 8;

type ReasoningCacheEntry = {
  chars: number;
  expiresAt: number;
  text: string;
  state: ReasoningStreamState;
  inCache: boolean;
  presentation?: ReasoningPresentation;
  summary?: ReasoningSummary;
};

const reasoningCache = new Map<string, ReasoningCacheEntry>();
let reasoningCacheChars = 0;
const reasoningStreamSlots: ReasoningCacheEntry[] = [];
let reasoningStreamSlotChars = 0;

export function clearReasoningPresentationCache(): void {
  for (const entry of reasoningCache.values()) entry.inCache = false;
  reasoningCache.clear();
  reasoningCacheChars = 0;
  reasoningStreamSlots.length = 0;
  reasoningStreamSlotChars = 0;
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

function isSpaceOrTabCode(code: number): boolean {
  return code === 32 || code === 9;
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

type PlainTitleSnapshot = { output: string; hasOutput: boolean };

class IncrementalPlainTitle {
  output = '';
  raw = '';
  hasSpecialSyntax = false;
  pendingSpace = false;
  hasOutput = false;

  appendChar(ch: string): void {
    this.raw += ch;
    if (ch === '`' || ch === '[' || ch === '<') this.hasSpecialSyntax = true;
    if (this.hasSpecialSyntax) return;
    const code = ch.charCodeAt(0);
    if (code === 42 || code === 95 || code === 126) return;
    if (isWhitespaceCode(code)) {
      if (this.hasOutput) this.pendingSpace = true;
      return;
    }
    if (this.pendingSpace) {
      this.output += ' ';
      this.pendingSpace = false;
    }
    this.output += ch;
    this.hasOutput = true;
  }

  appendText(text: string): void {
    for (let index = 0; index < text.length; index++) {
      this.appendChar(text[index]);
    }
  }

  getTitle(): string {
    return this.hasSpecialSyntax ? plainTitle(this.raw) : this.output;
  }

  clone(): IncrementalPlainTitle {
    const copy = new IncrementalPlainTitle();
    copy.output = this.output;
    copy.raw = this.raw;
    copy.hasSpecialSyntax = this.hasSpecialSyntax;
    copy.pendingSpace = this.pendingSpace;
    copy.hasOutput = this.hasOutput;
    return copy;
  }
}

function longestSuffixProperPrefix(value: string, target: string): number {
  const maxLength = Math.min(target.length - 1, value.length);
  for (let length = maxLength; length > 0; length--) {
    if (value.endsWith(target.slice(0, length))) return length;
  }
  return 0;
}

function firstNonWhitespaceIndex(value: string): number {
  for (let index = 0; index < value.length; index++) {
    if (!isWhitespaceCode(value.charCodeAt(index))) return index;
  }
  return value.length;
}

class VisibleBodyState {
  valueText = '';
  htmlMode = false;
  removedPrefixTrimmed = '';
  removedPrefixHasNonWs = false;
  tail = '';
  inComment = false;
  closeTail = '';
  unclosedResult = '';
  unclosedHasNonWs = false;

  append(text: string): void {
    if (!text) return;
    if (!this.htmlMode) {
      const angleIndex = text.indexOf('<');
      this.valueText += text;
      if (angleIndex === -1) return;
      this.enableHtmlMode();
      this.scanText(this.valueText);
      return;
    }
    this.valueText += text;
    this.scanText(text);
  }

  private enableHtmlMode(): void {
    this.htmlMode = true;
    this.removedPrefixTrimmed = '';
    this.removedPrefixHasNonWs = false;
    this.tail = '';
    this.inComment = false;
    this.closeTail = '';
    this.unclosedResult = '';
    this.unclosedHasNonWs = false;
  }

  private appendToRemovedPrefix(text: string): void {
    if (!text) return;
    if (!this.removedPrefixHasNonWs) {
      const start = firstNonWhitespaceIndex(text);
      if (start === text.length) return;
      this.removedPrefixHasNonWs = true;
      this.removedPrefixTrimmed += text.slice(start);
      return;
    }
    this.removedPrefixTrimmed += text;
  }

  private appendToUnclosed(text: string): void {
    if (!text) return;
    if (!this.unclosedHasNonWs) {
      const start = firstNonWhitespaceIndex(text);
      if (start === text.length) return;
      this.unclosedHasNonWs = true;
      this.unclosedResult += text.slice(start);
      return;
    }
    this.unclosedResult += text;
  }

  private scanText(text: string): void {
    for (let index = 0; index < text.length; index++) {
      const ch = text[index];
      if (!this.inComment) {
        const combined = this.tail + ch;
        if (combined.endsWith('<!--')) {
          this.tail = '';
          this.inComment = true;
          this.closeTail = '';
          this.unclosedResult = this.removedPrefixTrimmed;
          this.unclosedHasNonWs = this.removedPrefixHasNonWs;
          continue;
        }
        const keep = longestSuffixProperPrefix(combined, '<!--');
        this.appendToRemovedPrefix(combined.slice(0, combined.length - keep));
        this.tail = keep > 0 ? combined.slice(combined.length - keep) : '';
        continue;
      }
      const combined = this.closeTail + ch;
      if (combined.endsWith('-->')) {
        this.inComment = false;
        this.closeTail = '';
        this.tail = '';
        this.unclosedResult = '';
        this.unclosedHasNonWs = false;
        continue;
      }
      this.appendToUnclosed(ch);
      const keep = longestSuffixProperPrefix(combined, '-->');
      this.closeTail = keep > 0 ? combined.slice(combined.length - keep) : '';
    }
  }

  getVisible(): string {
    if (!this.valueText) return '';
    if (!this.htmlMode) return this.valueText;
    if (this.inComment) return this.unclosedHasNonWs ? this.unclosedResult : '';
    return this.removedPrefixHasNonWs || this.tail.length > 0 ? this.valueText : '';
  }

  hasVisible(): boolean {
    if (!this.valueText) return false;
    if (!this.htmlMode) return true;
    if (this.inComment) return this.unclosedHasNonWs;
    return this.removedPrefixHasNonWs || this.tail.length > 0;
  }

  clone(): VisibleBodyState {
    const copy = new VisibleBodyState();
    copy.valueText = this.valueText;
    copy.htmlMode = this.htmlMode;
    copy.removedPrefixTrimmed = this.removedPrefixTrimmed;
    copy.removedPrefixHasNonWs = this.removedPrefixHasNonWs;
    copy.tail = this.tail;
    copy.inComment = this.inComment;
    copy.closeTail = this.closeTail;
    copy.unclosedResult = this.unclosedResult;
    copy.unclosedHasNonWs = this.unclosedHasNonWs;
    return copy;
  }
}

class HtmlHeadingCandidate {
  status: 'pending' | 'matched' | 'failed' = 'pending';
  stage: 'prefix' | 'openingTag' | 'content' = 'prefix';
  level = '';
  consumed = 0;
  contentText = '';
  window = '';
  matchedTitle: string | undefined;
  matchedEnd = 0;

  feed(ch: string, index: number): void {
    if (this.status !== 'pending') return;
    if (this.stage === 'prefix') {
      const position = this.consumed;
      if (position === 0) {
        if (ch !== '<') {
          this.status = 'failed';
          return;
        }
      } else if (position === 1) {
        if (ch !== 'h' && ch !== 'H') {
          this.status = 'failed';
          return;
        }
      } else if (position === 2) {
        if (ch < '1' || ch > '6') {
          this.status = 'failed';
          return;
        }
        this.level = ch;
      } else if (position === 3) {
        if (ch === '>') {
          this.stage = 'content';
        } else if (!isWhitespaceCode(ch.charCodeAt(0))) {
          this.status = 'failed';
          return;
        } else {
          this.stage = 'openingTag';
        }
      }
      this.consumed++;
      return;
    }
    if (this.stage === 'openingTag') {
      if (ch === '>') this.stage = 'content';
      return;
    }
    this.contentText += ch;
    this.window = `${this.window}${ch}`.slice(-5);
    if (
      this.window.length === 5 &&
      this.window[0] === '<' &&
      this.window[1] === '/' &&
      (this.window[2] === 'h' || this.window[2] === 'H') &&
      this.window[3] === this.level &&
      this.window[4] === '>'
    ) {
      const value = this.contentText.slice(0, this.contentText.length - 5);
      const title = value ? plainTitle(value) : '';
      if (!title) {
        this.status = 'failed';
        return;
      }
      this.status = 'matched';
      this.matchedTitle = title;
      this.matchedEnd = index + 1;
    }
  }

  getResult(): { title: string; end: number } | undefined {
    if (this.status !== 'matched' || !this.matchedTitle) return undefined;
    return { title: this.matchedTitle, end: this.matchedEnd };
  }

  clone(): HtmlHeadingCandidate {
    const copy = new HtmlHeadingCandidate();
    copy.status = this.status;
    copy.stage = this.stage;
    copy.level = this.level;
    copy.consumed = this.consumed;
    copy.contentText = this.contentText;
    copy.window = this.window;
    copy.matchedTitle = this.matchedTitle;
    copy.matchedEnd = this.matchedEnd;
    return copy;
  }
}

class AtxRestTracker {
  plain = new IncrementalPlainTitle();
  lastNonSpaceTabSnapshot: PlainTitleSnapshot = { output: '', hasOutput: false };
  lastNonSpaceTabRawLength = 0;
  suffixState: 'normal' | 'preHashSpace' | 'postHashSpace' | 'hashes' = 'normal';
  suffixBase: PlainTitleSnapshot = { output: '', hasOutput: false };
  suffixBaseRawLength = 0;

  appendChar(ch: string): void {
    const code = ch.charCodeAt(0);
    const isSpaceTab = isSpaceOrTabCode(code);
    if (isSpaceTab) {
      if (this.suffixState === 'normal') this.suffixState = 'preHashSpace';
      else if (this.suffixState === 'hashes') this.suffixState = 'postHashSpace';
    } else if (ch === '#') {
      if (this.suffixState === 'preHashSpace' || this.suffixState === 'postHashSpace') {
        this.suffixState = 'hashes';
        this.suffixBase = {
          output: this.lastNonSpaceTabSnapshot.output,
          hasOutput: this.lastNonSpaceTabSnapshot.hasOutput,
        };
        this.suffixBaseRawLength = this.lastNonSpaceTabRawLength;
      }
    } else {
      this.suffixState = 'normal';
    }
    this.plain.appendChar(ch);
    if (!isSpaceTab) {
      this.lastNonSpaceTabSnapshot = {
        output: this.plain.output,
        hasOutput: this.plain.hasOutput,
      };
      this.lastNonSpaceTabRawLength = this.plain.raw.length;
    }
  }

  getTitle(): string {
    if (this.suffixState === 'hashes' || this.suffixState === 'postHashSpace') {
      if (this.plain.hasSpecialSyntax) {
        return plainTitle(this.plain.raw.slice(0, this.suffixBaseRawLength));
      }
      return this.suffixBase.output;
    }
    return this.plain.getTitle();
  }

  clone(): AtxRestTracker {
    const copy = new AtxRestTracker();
    copy.plain = this.plain.clone();
    copy.lastNonSpaceTabSnapshot = { ...this.lastNonSpaceTabSnapshot };
    copy.lastNonSpaceTabRawLength = this.lastNonSpaceTabRawLength;
    copy.suffixState = this.suffixState;
    copy.suffixBase = { ...this.suffixBase };
    copy.suffixBaseRawLength = this.suffixBaseRawLength;
    return copy;
  }
}

class AtxHeadingCandidate {
  phase: 'start' | 'hash' | 'afterHash' | 'content' | 'done' | 'failed' = 'start';
  hashCount = 0;
  tracker = new AtxRestTracker();
  fixedTitle: string | undefined;
  fixedEnd = 0;

  feed(ch: string, index: number): void {
    if (this.phase === 'done' || this.phase === 'failed') return;
    if (this.phase === 'start') {
      if (ch !== '#') {
        this.phase = 'failed';
        return;
      }
      this.phase = 'hash';
      this.hashCount = 1;
      return;
    }
    if (this.phase === 'hash') {
      if (ch === '#') {
        if (this.hashCount >= 6) {
          this.phase = 'failed';
          return;
        }
        this.hashCount++;
        return;
      }
      if (isSpaceOrTabCode(ch.charCodeAt(0))) {
        this.phase = 'afterHash';
        return;
      }
      this.phase = 'failed';
      return;
    }
    if (this.phase === 'afterHash') {
      const code = ch.charCodeAt(0);
      if (isSpaceOrTabCode(code)) return;
      if (ch === '\n') {
        this.phase = 'failed';
        return;
      }
      this.phase = 'content';
      this.tracker.appendChar(ch);
      return;
    }
    if (ch === '\n') {
      const title = this.tracker.getTitle();
      if (title) {
        this.phase = 'done';
        this.fixedTitle = title;
        this.fixedEnd = index + 1;
      } else {
        this.phase = 'failed';
      }
      return;
    }
    this.tracker.appendChar(ch);
  }

  getResult(currentLength: number): { title: string; end: number } | undefined {
    if (this.phase === 'done') {
      if (!this.fixedTitle) return undefined;
      return { title: this.fixedTitle, end: this.fixedEnd };
    }
    if (this.phase !== 'content') return undefined;
    const title = this.tracker.getTitle();
    if (!title) return undefined;
    return { title, end: currentLength };
  }

  clone(): AtxHeadingCandidate {
    const copy = new AtxHeadingCandidate();
    copy.phase = this.phase;
    copy.hashCount = this.hashCount;
    copy.tracker = this.tracker.clone();
    copy.fixedTitle = this.fixedTitle;
    copy.fixedEnd = this.fixedEnd;
    return copy;
  }
}

class SetextHeadingCandidate {
  phase: 'firstLine' | 'afterNewline' | 'underline' | 'done' | 'failed' = 'firstLine';
  firstTitle = new IncrementalPlainTitle();
  hasFirstLineChars = false;
  title: string | undefined;
  marker = '';
  seenTrailingSpace = false;
  fixedTitle: string | undefined;
  fixedEnd = 0;

  feed(ch: string, index: number): void {
    if (this.phase === 'done' || this.phase === 'failed') return;
    if (this.phase === 'firstLine') {
      if (ch === '\n') {
        if (!this.hasFirstLineChars) {
          this.phase = 'failed';
          return;
        }
        const title = this.firstTitle.getTitle();
        if (!title) {
          this.phase = 'failed';
          return;
        }
        this.title = title;
        this.phase = 'afterNewline';
        return;
      }
      this.hasFirstLineChars = true;
      this.firstTitle.appendChar(ch);
      return;
    }
    if (this.phase === 'afterNewline') {
      if (ch === '=' || ch === '-') {
        this.phase = 'underline';
        this.marker = ch;
        this.seenTrailingSpace = false;
        return;
      }
      this.phase = 'failed';
      return;
    }
    if (ch === '\n') {
      if (this.title) {
        this.phase = 'done';
        this.fixedTitle = this.title;
        this.fixedEnd = index + 1;
      } else {
        this.phase = 'failed';
      }
      return;
    }
    if (isSpaceOrTabCode(ch.charCodeAt(0))) {
      this.seenTrailingSpace = true;
      return;
    }
    if (!this.seenTrailingSpace && ch === this.marker) return;
    this.phase = 'failed';
  }

  getResult(currentLength: number): { title: string; end: number } | undefined {
    if (this.phase === 'done') {
      if (!this.fixedTitle) return undefined;
      return { title: this.fixedTitle, end: this.fixedEnd };
    }
    if (this.phase !== 'underline' || !this.title) return undefined;
    return { title: this.title, end: currentLength };
  }

  clone(): SetextHeadingCandidate {
    const copy = new SetextHeadingCandidate();
    copy.phase = this.phase;
    copy.firstTitle = this.firstTitle.clone();
    copy.hasFirstLineChars = this.hasFirstLineChars;
    copy.title = this.title;
    copy.marker = this.marker;
    copy.seenTrailingSpace = this.seenTrailingSpace;
    copy.fixedTitle = this.fixedTitle;
    copy.fixedEnd = this.fixedEnd;
    return copy;
  }
}

class BoldHeadingCandidate {
  phase: 'start' | 'prefix2' | 'content' | 'done' | 'failed' = 'start';
  firstChar = '';
  delim = '';
  plain = new IncrementalPlainTitle();
  unfed = '';
  charsLength = 0;
  trailingSpaces = 0;
  fixedTitle: string | undefined;
  fixedEnd = 0;

  feed(ch: string, index: number): void {
    if (this.phase === 'done' || this.phase === 'failed') return;
    if (this.phase === 'start') {
      if (ch !== '*' && ch !== '_') {
        this.phase = 'failed';
        return;
      }
      this.firstChar = ch;
      this.phase = 'prefix2';
      return;
    }
    if (this.phase === 'prefix2') {
      if (ch !== this.firstChar) {
        this.phase = 'failed';
        return;
      }
      this.delim = ch + ch;
      this.phase = 'content';
      return;
    }
    if (ch === '\n') {
      const title = this.getCurrentTitle();
      if (title) {
        this.phase = 'done';
        this.fixedTitle = title;
        this.fixedEnd = index + 1;
      } else {
        this.phase = 'failed';
      }
      return;
    }
    this.charsLength++;
    if (isSpaceOrTabCode(ch.charCodeAt(0))) this.trailingSpaces++;
    else this.trailingSpaces = 0;
    this.unfed += ch;
    const trimmedLength = this.charsLength - this.trailingSpaces;
    const target = Math.max(0, trimmedLength - 2);
    const fed = this.charsLength - this.unfed.length;
    if (target > fed) {
      const add = target - fed;
      this.plain.appendText(this.unfed.slice(0, add));
      this.unfed = this.unfed.slice(add);
    }
  }

  private getCurrentTitle(): string {
    const trimmedLength = this.charsLength - this.trailingSpaces;
    if (trimmedLength < 3) return '';
    if (!this.unfed.startsWith(this.delim)) return '';
    return this.plain.getTitle();
  }

  getResult(currentLength: number): { title: string; end: number } | undefined {
    if (this.phase === 'done') {
      if (!this.fixedTitle) return undefined;
      return { title: this.fixedTitle, end: this.fixedEnd };
    }
    if (this.phase !== 'content') return undefined;
    const title = this.getCurrentTitle();
    if (!title) return undefined;
    return { title, end: currentLength };
  }

  clone(): BoldHeadingCandidate {
    const copy = new BoldHeadingCandidate();
    copy.phase = this.phase;
    copy.firstChar = this.firstChar;
    copy.delim = this.delim;
    copy.plain = this.plain.clone();
    copy.unfed = this.unfed;
    copy.charsLength = this.charsLength;
    copy.trailingSpaces = this.trailingSpaces;
    copy.fixedTitle = this.fixedTitle;
    copy.fixedEnd = this.fixedEnd;
    return copy;
  }
}

class HeadingTracker {
  html = new HtmlHeadingCandidate();
  atx = new AtxHeadingCandidate();
  setext = new SetextHeadingCandidate();
  bold = new BoldHeadingCandidate();

  private hasActiveCandidate(): boolean {
    return (
      this.html.status === 'pending' ||
      (this.atx.phase !== 'done' && this.atx.phase !== 'failed') ||
      (this.setext.phase !== 'done' && this.setext.phase !== 'failed') ||
      (this.bold.phase !== 'done' && this.bold.phase !== 'failed')
    );
  }

  append(chunk: string, startIndex: number): void {
    if (!this.hasActiveCandidate()) return;
    for (let index = 0; index < chunk.length; index++) {
      const ch = chunk[index];
      const position = startIndex + index;
      if (this.html.status === 'pending') this.html.feed(ch, position);
      if (this.atx.phase !== 'done' && this.atx.phase !== 'failed') {
        this.atx.feed(ch, position);
      }
      if (this.setext.phase !== 'done' && this.setext.phase !== 'failed') {
        this.setext.feed(ch, position);
      }
      if (this.bold.phase !== 'done' && this.bold.phase !== 'failed') {
        this.bold.feed(ch, position);
      }
      if (!this.hasActiveCandidate()) break;
    }
  }

  getHeading(currentLength: number): { title: string; end: number } | undefined {
    return (
      this.html.getResult() ??
      this.atx.getResult(currentLength) ??
      this.setext.getResult(currentLength) ??
      this.bold.getResult(currentLength)
    );
  }

  clone(): HeadingTracker {
    const copy = new HeadingTracker();
    copy.html = this.html.clone();
    copy.atx = this.atx.clone();
    copy.setext = this.setext.clone();
    copy.bold = this.bold.clone();
    return copy;
  }
}

class ReasoningParserState {
  content = '';
  headingTracker = new HeadingTracker();
  body = new VisibleBodyState();
  bodyStart = 0;
  bodyInitialized = false;
  lastHeadingEnd: number | undefined;

  append(chunk: string): void {
    if (!chunk) return;
    const oldLength = this.content.length;
    this.content += chunk;
    this.headingTracker.append(chunk, oldLength);
    const newLength = this.content.length;
    const heading = this.headingTracker.getHeading(newLength);
    let desiredStart: number;
    if (heading) {
      if (this.lastHeadingEnd === heading.end) {
        if (this.bodyStart === oldLength) {
          let index = oldLength;
          while (index < newLength && isWhitespaceCode(this.content.charCodeAt(index))) {
            index++;
          }
          desiredStart = index;
        } else {
          desiredStart = this.bodyStart;
        }
      } else {
        let index = heading.end;
        while (index < newLength && isWhitespaceCode(this.content.charCodeAt(index))) {
          index++;
        }
        desiredStart = index;
      }
    } else {
      desiredStart = 0;
    }
    const headingEnd = heading ? heading.end : undefined;
    const headingChanged = headingEnd !== this.lastHeadingEnd;
    if (headingChanged || !this.bodyInitialized || desiredStart !== this.bodyStart) {
      this.body = new VisibleBodyState();
      this.body.append(this.content.slice(desiredStart));
      this.bodyStart = desiredStart;
      this.bodyInitialized = true;
    } else {
      const from = Math.max(oldLength, this.bodyStart);
      if (newLength > from) {
        if (from === oldLength) this.body.append(chunk);
        else this.body.append(this.content.slice(from, newLength));
      }
    }
    this.lastHeadingEnd = headingEnd;
  }

  getPresentation(): ReasoningPresentation {
    const heading = this.headingTracker.getHeading(this.content.length);
    const body = this.body.getVisible();
    return heading ? { title: heading.title, body } : { body };
  }

  getSummary(): ReasoningSummary {
    const heading = this.headingTracker.getHeading(this.content.length);
    return { title: heading?.title, hasBody: this.body.hasVisible() };
  }

  clone(): ReasoningParserState {
    const copy = new ReasoningParserState();
    copy.content = this.content;
    copy.headingTracker = this.headingTracker.clone();
    copy.body = this.body.clone();
    copy.bodyStart = this.bodyStart;
    copy.bodyInitialized = this.bodyInitialized;
    copy.lastHeadingEnd = this.lastHeadingEnd;
    return copy;
  }
}

class ReasoningStreamState {
  private parser = new ReasoningParserState();
  private rawCarry = '';
  private pendingCR = false;
  private pendingTrailingWhitespace = '';

  appendSuffix(suffix: string): void {
    if (!suffix) return;
    if (!this.rawCarry && !this.pendingCR && !suffix.includes('[') && !suffix.includes('\r')) {
      this.feedNormalized(suffix);
      return;
    }
    const combined = this.rawCarry + suffix;
    this.rawCarry = '';
    const parts: string[] = [];
    let segmentStart = 0;
    const flushSegment = (end: number): void => {
      if (end > segmentStart) parts.push(combined.slice(segmentStart, end));
    };
    const push = (value: string): void => {
      if (value) parts.push(value);
    };
    let index = 0;
    while (index < combined.length) {
      if (this.pendingCR) {
        if (combined[index] === '[') {
          const remaining = combined.length - index;
          if (remaining >= REDACTED_MARKER.length && combined.startsWith(REDACTED_MARKER, index)) {
            index += REDACTED_MARKER.length;
            segmentStart = index;
            continue;
          }
          if (remaining < REDACTED_MARKER.length) {
            const tail = combined.slice(index);
            if (REDACTED_MARKER.startsWith(tail)) {
              flushSegment(index);
              this.rawCarry = tail;
              segmentStart = combined.length;
              index = combined.length;
              break;
            }
          }
        }
        if (combined[index] === '\n') {
          push('\n');
          this.pendingCR = false;
          index++;
          segmentStart = index;
          continue;
        }
        push('\n');
        this.pendingCR = false;
        segmentStart = index;
        continue;
      }
      const ch = combined[index];
      if (ch === '[') {
        const remaining = combined.length - index;
        if (remaining >= REDACTED_MARKER.length && combined.startsWith(REDACTED_MARKER, index)) {
          flushSegment(index);
          index += REDACTED_MARKER.length;
          segmentStart = index;
          continue;
        }
        if (remaining < REDACTED_MARKER.length) {
          const tail = combined.slice(index);
          if (REDACTED_MARKER.startsWith(tail)) {
            flushSegment(index);
            this.rawCarry = tail;
            segmentStart = combined.length;
            index = combined.length;
            break;
          }
        }
        index++;
        continue;
      }
      if (ch === '\r') {
        flushSegment(index);
        this.pendingCR = true;
        index++;
        segmentStart = index;
        continue;
      }
      index++;
    }
    flushSegment(combined.length);
    if (parts.length === 0) return;
    this.feedNormalized(parts.length === 1 ? parts[0] : parts.join(''));
  }

  private feedNormalized(text: string): void {
    if (!text) return;
    let end = text.length;
    while (end > 0 && isWhitespaceCode(text.charCodeAt(end - 1))) end--;
    if (this.parser.content.length === 0) {
      const start = firstNonWhitespaceIndex(text);
      if (start === text.length) return;
      this.pendingTrailingWhitespace = text.slice(end);
      this.parser.append(text.slice(start, end));
      return;
    }
    if (end === 0) {
      this.pendingTrailingWhitespace += text;
      return;
    }
    const trailing = text.slice(end);
    const toAppend = this.pendingTrailingWhitespace + text.slice(0, end);
    this.pendingTrailingWhitespace = trailing;
    this.parser.append(toAppend);
  }

  getCurrentParserState(): ReasoningParserState {
    if (this.rawCarry) {
      const copy = this.parser.clone();
      if (this.parser.content.length === 0) {
        copy.append(this.rawCarry);
        return copy;
      }
      const newline = this.pendingCR ? '\n' : '';
      copy.append(this.pendingTrailingWhitespace + newline + this.rawCarry);
      return copy;
    }
    return this.parser;
  }
}

function pruneExpiredStreamSlots(now: number): void {
  for (let index = reasoningStreamSlots.length - 1; index >= 0; index--) {
    const entry = reasoningStreamSlots[index];
    if (entry.expiresAt <= now) {
      reasoningStreamSlotChars -= entry.chars;
      reasoningStreamSlots.splice(index, 1);
    }
  }
}

function moveSlotToRecent(entry: ReasoningCacheEntry, now: number, refreshExpiry: boolean): void {
  const index = reasoningStreamSlots.indexOf(entry);
  if (index !== -1) reasoningStreamSlots.splice(index, 1);
  if (refreshExpiry) entry.expiresAt = now + REASONING_CACHE_TTL_MS;
  reasoningStreamSlots.push(entry);
  if (index === -1) reasoningStreamSlotChars += entry.chars;
  while (
    reasoningStreamSlots.length > REASONING_STREAM_SLOT_MAX_ENTRIES ||
    reasoningStreamSlotChars > REASONING_CACHE_MAX_CHARS
  ) {
    const oldest = reasoningStreamSlots.shift();
    if (!oldest) break;
    reasoningStreamSlotChars -= oldest.chars;
  }
}

function removeStreamSlot(entry: ReasoningCacheEntry): void {
  const index = reasoningStreamSlots.indexOf(entry);
  if (index === -1) return;
  reasoningStreamSlots.splice(index, 1);
  reasoningStreamSlotChars -= entry.chars;
}

function getCachedReasoningEntry(text: string, now: number): ReasoningCacheEntry | undefined {
  const entry = reasoningCache.get(text);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    reasoningCache.delete(text);
    reasoningCacheChars -= entry.chars;
    entry.inCache = false;
    removeStreamSlot(entry);
    return undefined;
  }
  return entry;
}

function insertCachedReasoningEntry(entry: ReasoningCacheEntry): void {
  if (entry.chars > REASONING_CACHE_MAX_CHARS) return;
  if (entry.inCache) {
    reasoningCache.delete(entry.text);
    reasoningCacheChars -= entry.chars;
    entry.inCache = false;
  }
  reasoningCache.set(entry.text, entry);
  reasoningCacheChars += entry.chars;
  entry.inCache = true;
  while (
    reasoningCache.size > REASONING_CACHE_MAX_ENTRIES ||
    reasoningCacheChars > REASONING_CACHE_MAX_CHARS
  ) {
    const oldestKey = reasoningCache.keys().next().value;
    if (oldestKey === undefined) break;
    if (oldestKey === entry.text) break;
    const oldest = reasoningCache.get(oldestKey);
    reasoningCache.delete(oldestKey);
    if (oldest) {
      reasoningCacheChars -= oldest.chars;
      oldest.inCache = false;
    }
  }
}

function createReasoningEntry(text: string, now: number): ReasoningCacheEntry {
  const state = new ReasoningStreamState();
  state.appendSuffix(text);
  return {
    chars: text.length,
    expiresAt: now + REASONING_CACHE_TTL_MS,
    text,
    state,
    inCache: false,
  };
}

function acquireReasoningEntry(text: string, now: number): ReasoningCacheEntry {
  pruneExpiredStreamSlots(now);

  let exactSlot: ReasoningCacheEntry | undefined;
  let extensionSlot: ReasoningCacheEntry | undefined;
  for (const slot of reasoningStreamSlots) {
    if (slot.text.length === text.length) {
      if (slot.text === text) {
        exactSlot = slot;
        break;
      }
      continue;
    }
    if (
      slot.text.length < text.length &&
      text.slice(0, slot.text.length) === slot.text &&
      (!extensionSlot || slot.text.length > extensionSlot.text.length)
    ) {
      extensionSlot = slot;
    }
  }
  if (exactSlot) {
    moveSlotToRecent(exactSlot, now, false);
    return exactSlot;
  }

  if (extensionSlot) {
    const prefixLength = extensionSlot.text.length;
    removeStreamSlot(extensionSlot);
    if (extensionSlot.inCache) {
      reasoningCache.delete(extensionSlot.text);
      reasoningCacheChars -= extensionSlot.chars;
      extensionSlot.inCache = false;
    }
    extensionSlot.state.appendSuffix(text.slice(prefixLength));
    extensionSlot.text = text;
    extensionSlot.chars = text.length;
    extensionSlot.expiresAt = now + REASONING_CACHE_TTL_MS;
    extensionSlot.presentation = undefined;
    extensionSlot.summary = undefined;
    if (extensionSlot.chars <= REASONING_CACHE_MAX_CHARS) {
      moveSlotToRecent(extensionSlot, now, false);
    }
    return extensionSlot;
  }

  const cached = getCachedReasoningEntry(text, now);
  if (cached) {
    moveSlotToRecent(cached, now, false);
    return cached;
  }

  const entry = createReasoningEntry(text, now);
  if (entry.chars <= REASONING_CACHE_MAX_CHARS) {
    insertCachedReasoningEntry(entry);
    moveSlotToRecent(entry, now, false);
  }
  return entry;
}

function getReasoningEntryPresentation(entry: ReasoningCacheEntry): ReasoningPresentation {
  if (entry.presentation) return entry.presentation;
  const presentation = entry.state.getCurrentParserState().getPresentation();
  entry.presentation = presentation;
  if (!entry.summary) {
    entry.summary = { title: presentation.title, hasBody: presentation.body.length > 0 };
  }
  return presentation;
}

export function getReasoningPresentation(text: string): ReasoningPresentation {
  const entry = acquireReasoningEntry(text, Date.now());
  return getReasoningEntryPresentation(entry);
}

export function getReasoningSummary(text: string): ReasoningSummary {
  const now = Date.now();
  const entry = acquireReasoningEntry(text, now);
  if (entry.summary) return entry.summary;
  if (entry.presentation) {
    const summary = {
      title: entry.presentation.title,
      hasBody: entry.presentation.body.length > 0,
    };
    entry.summary = summary;
    return summary;
  }
  const summary = entry.state.getCurrentParserState().getSummary();
  entry.summary = summary;
  return summary;
}

export function getReasoningView(text: string): ReasoningView {
  const entry = acquireReasoningEntry(text, Date.now());
  if (entry.presentation && entry.summary) {
    return { presentation: entry.presentation, summary: entry.summary };
  }
  const parser = entry.state.getCurrentParserState();
  const presentation = entry.presentation ?? parser.getPresentation();
  const summary = entry.summary ?? {
    title: presentation.title,
    hasBody: presentation.body.length > 0,
  };
  entry.presentation = presentation;
  entry.summary = summary;
  return { presentation, summary };
}
