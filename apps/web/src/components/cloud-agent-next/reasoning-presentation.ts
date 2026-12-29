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

export const REASONING_CACHE_MAX_ENTRIES = 128;
export const REASONING_CACHE_MAX_CHARS = 1_000_000;
export const REASONING_CACHE_TTL_MS = 30_000;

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

function trimStartWhitespace(value: string): string {
  let start = 0;
  while (start < value.length && isWhitespaceCode(value.charCodeAt(start))) start++;
  return start === 0 ? value : value.slice(start);
}

function anyNonWhitespace(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    if (!isWhitespaceCode(value.charCodeAt(index))) return true;
  }
  return false;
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

function readAtxHeading(text: string): { title: string; length: number } | undefined {
  let position = 0;
  let hashes = 0;
  while (hashes < 6 && text.charCodeAt(position) === 35) {
    position++;
    hashes++;
  }
  if (hashes === 0 || text.charCodeAt(position) === 35) return undefined;
  const whitespaceStart = position;
  while (
    position < text.length &&
    (text.charCodeAt(position) === 32 || text.charCodeAt(position) === 9)
  ) {
    position++;
  }
  if (position === whitespaceStart) return undefined;
  const newline = text.indexOf('\n', position);
  const lineEnd = newline === -1 ? text.length : newline;
  const rest = text.slice(position, lineEnd);
  if (!rest) return undefined;

  let hashEnd = rest.length;
  while (hashEnd > 0) {
    const code = rest.charCodeAt(hashEnd - 1);
    if (code !== 32 && code !== 9) break;
    hashEnd--;
  }
  let hashStart = hashEnd;
  while (hashStart > 0 && rest.charCodeAt(hashStart - 1) === 35) hashStart--;
  let captureEnd = rest.length;
  if (hashStart < hashEnd && hashStart > 0) {
    const before = rest.charCodeAt(hashStart - 1);
    if (before === 32 || before === 9) {
      let suffixStart = hashStart - 1;
      while (suffixStart > 0) {
        const code = rest.charCodeAt(suffixStart - 1);
        if (code !== 32 && code !== 9) break;
        suffixStart--;
      }
      if (suffixStart > 0) captureEnd = suffixStart;
    }
  }
  const title = plainTitle(rest.slice(0, captureEnd));
  if (!title) return undefined;
  return {
    title,
    length: lineEnd + (lineEnd < text.length ? 1 : 0),
  };
}

class BodyScanner {
  private bText = '';
  private finalized = '';
  private finalizedNonWs = false;
  private outsidePending = '';
  private inComment = false;
  private commentContent = '';
  private commentNonWs = false;
  private commentTail = '';

  clone(): BodyScanner {
    return Object.assign(new BodyScanner(), this);
  }

  appendBody(chunk: string): void {
    if (!chunk) return;
    this.bText += chunk;
    if (this.inComment) {
      const rest = this.processInside(chunk);
      if (rest !== null && rest.length > 0) this.processOutside(rest);
      return;
    }
    this.processOutside(chunk);
  }

  private emitFinalized(text: string): void {
    if (!text) return;
    this.finalized += text;
    if (!this.finalizedNonWs && anyNonWhitespace(text)) this.finalizedNonWs = true;
  }

  private appendComment(text: string): void {
    if (!text) return;
    this.commentContent += text;
    if (!this.commentNonWs && anyNonWhitespace(text)) this.commentNonWs = true;
  }

  private processOutside(segment: string): void {
    let remaining = segment;
    while (remaining.length > 0) {
      const combined = this.outsidePending + remaining;
      const opener = combined.indexOf('<!--');
      if (opener === -1) {
        let keep = 0;
        if (combined.endsWith('<!-')) keep = 3;
        else if (combined.endsWith('<!')) keep = 2;
        else if (combined.endsWith('<')) keep = 1;
        this.emitFinalized(combined.slice(0, combined.length - keep));
        this.outsidePending = keep > 0 ? combined.slice(combined.length - keep) : '';
        return;
      }
      this.emitFinalized(combined.slice(0, opener));
      this.outsidePending = '';
      this.inComment = true;
      this.commentContent = '';
      this.commentNonWs = false;
      this.commentTail = '';
      const rest = this.processInside(combined.slice(opener + 4));
      if (rest === null) return;
      remaining = rest;
    }
  }

  private processInside(segment: string): string | null {
    const search = this.commentTail + segment;
    const closer = search.indexOf('-->');
    if (closer === -1) {
      this.appendComment(segment);
      this.commentTail = search.length >= 2 ? search.slice(-2) : search;
      return null;
    }
    const consumedFromSegment = closer + 3 - this.commentTail.length;
    const rest = segment.slice(consumedFromSegment);
    this.inComment = false;
    this.commentContent = '';
    this.commentNonWs = false;
    this.commentTail = '';
    return rest;
  }

  hasVisible(): boolean {
    if (this.inComment) return this.finalizedNonWs || this.commentNonWs;
    return this.finalizedNonWs || this.outsidePending.length > 0;
  }

  materialize(): string {
    if (this.inComment) {
      if (!(this.finalizedNonWs || this.commentNonWs)) return '';
      return trimStartWhitespace(this.finalized + this.commentContent);
    }
    if (!(this.finalizedNonWs || this.outsidePending.length > 0)) return '';
    return this.bText;
  }
}

type HeadingInfo = { title: string; length: number };

function findHtmlClosingTag(value: string, level: string): number {
  let from = 0;
  for (;;) {
    const index = value.indexOf('</', from);
    if (index === -1) return -1;
    if (
      index + 4 < value.length &&
      (value.charCodeAt(index + 2) === 104 || value.charCodeAt(index + 2) === 72) &&
      value[index + 3] === level &&
      value.charCodeAt(index + 4) === 62
    ) {
      return index;
    }
    from = index + 2;
  }
}

function longestHtmlClosingPrefix(value: string, level: string): number {
  const lower = `</h${level}>`;
  const upper = `</H${level}>`;
  const max = Math.min(4, value.length);
  for (let length = max; length > 0; length--) {
    const suffix = value.slice(value.length - length);
    if (lower.startsWith(suffix) || upper.startsWith(suffix)) return length;
  }
  return 0;
}

class HeadingDetector {
  totalLength = 0;
  private firstLine = '';
  private firstLineHead = '';
  private firstLineEnded = false;
  private firstLineVersion = 0;
  private secondLineLength = 0;
  private secondLineEnded = false;
  private secondLineMarkerSeen = false;
  private secondLineMarkerCode = 0;
  private secondLinePhase = 0;
  private secondLineInvalid = false;

  private atxCacheVersion = -1;
  private atxCacheEnded = false;
  private atxCache: HeadingInfo | undefined;
  private boldCacheVersion = -1;
  private boldCacheEnded = false;
  private boldCache: HeadingInfo | undefined;
  private setextTitleVersion = -1;
  private setextTitle = '';

  private htmlPhase:
    | 'expectLt'
    | 'expectH'
    | 'level'
    | 'afterLevel'
    | 'openTag'
    | 'content'
    | 'postClose'
    | 'done'
    | 'invalid' = 'expectLt';
  private htmlLevel = '';
  private htmlPending = '';
  private htmlContent = '';
  private htmlTitle = '';
  private htmlPostLength = 0;

  clone(): HeadingDetector {
    return Object.assign(new HeadingDetector(), this);
  }

  feed(chunk: string): void {
    if (!chunk) return;
    const chunkStartAbs = this.totalLength;
    this.totalLength += chunk.length;

    let position = 0;
    if (!this.firstLineEnded) {
      const newline = chunk.indexOf('\n');
      if (newline === -1) {
        this.appendFirstLine(chunk);
        position = chunk.length;
      } else {
        this.appendFirstLine(chunk.slice(0, newline));
        this.firstLineEnded = true;
        position = newline + 1;
      }
    }
    if (this.firstLineEnded && !this.secondLineEnded && position < chunk.length) {
      const newline = chunk.indexOf('\n', position);
      if (newline === -1) {
        this.consumeSecondLine(chunk.slice(position));
        position = chunk.length;
      } else {
        this.consumeSecondLine(chunk.slice(position, newline));
        this.secondLineEnded = true;
        position = newline + 1;
      }
    }

    this.feedHtml(chunk, chunkStartAbs);
  }

  private appendFirstLine(part: string): void {
    if (!part) return;
    this.firstLine += part;
    if (this.firstLineHead.length < 6) {
      this.firstLineHead += part.slice(0, 6 - this.firstLineHead.length);
    }
    this.firstLineVersion++;
  }

  private consumeSecondLine(text: string): void {
    if (!text) return;
    this.secondLineLength += text.length;
    if (this.secondLineInvalid) return;
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);
      if (!this.secondLineMarkerSeen) {
        if (code === 61 || code === 45) {
          this.secondLineMarkerSeen = true;
          this.secondLineMarkerCode = code;
          this.secondLinePhase = 1;
          continue;
        }
        this.secondLineInvalid = true;
        return;
      }
      if (this.secondLinePhase === 1) {
        if (code === this.secondLineMarkerCode) continue;
        if (code === 32 || code === 9) {
          this.secondLinePhase = 2;
          continue;
        }
        this.secondLineInvalid = true;
        return;
      }
      if (code !== 32 && code !== 9) {
        this.secondLineInvalid = true;
        return;
      }
    }
  }

  private feedHtml(chunk: string, chunkStartAbs: number): void {
    let index = 0;
    while (index < chunk.length) {
      const phase = this.htmlPhase;
      if (phase === 'invalid' || phase === 'done') return;
      if (phase === 'content') {
        const segment = chunk.slice(index);
        const closeEnd = this.processHtmlContent(segment, chunkStartAbs + index);
        if (closeEnd === -1) return;
        if (this.htmlPhase === 'invalid') return;
        index = closeEnd - chunkStartAbs;
        continue;
      }
      const code = chunk.charCodeAt(index);
      if (phase === 'expectLt') {
        if (code !== 60) {
          this.htmlPhase = 'invalid';
          return;
        }
        this.htmlPhase = 'expectH';
        index++;
        continue;
      }
      if (phase === 'expectH') {
        if (code !== 104 && code !== 72) {
          this.htmlPhase = 'invalid';
          return;
        }
        this.htmlPhase = 'level';
        index++;
        continue;
      }
      if (phase === 'level') {
        if (code < 49 || code > 54) {
          this.htmlPhase = 'invalid';
          return;
        }
        this.htmlLevel = chunk[index];
        this.htmlPhase = 'afterLevel';
        index++;
        continue;
      }
      if (phase === 'afterLevel') {
        if (code === 62) {
          this.htmlPhase = 'content';
          this.htmlPending = '';
          this.htmlContent = '';
          index++;
          continue;
        }
        if (isWhitespaceCode(code)) {
          this.htmlPhase = 'openTag';
          index++;
          continue;
        }
        this.htmlPhase = 'invalid';
        return;
      }
      if (phase === 'openTag') {
        index++;
        if (code === 62) {
          this.htmlPhase = 'content';
          this.htmlPending = '';
          this.htmlContent = '';
        }
        continue;
      }
      // postClose
      if (code === 32 || code === 9) {
        this.htmlPostLength++;
        index++;
        continue;
      }
      if (code === 10) {
        this.htmlPostLength++;
        this.htmlPhase = 'done';
        return;
      }
      this.htmlPhase = 'done';
      return;
    }
  }

  private processHtmlContent(segment: string, segmentStartAbs: number): number {
    const baseAbs = segmentStartAbs - this.htmlPending.length;
    const combined = this.htmlPending + segment;
    const closeIndex = findHtmlClosingTag(combined, this.htmlLevel);
    if (closeIndex !== -1) {
      this.htmlContent += combined.slice(0, closeIndex);
      const closeEndAbs = baseAbs + closeIndex + 5;
      const title = plainTitle(this.htmlContent);
      this.htmlPending = '';
      if (!title) {
        this.htmlPhase = 'invalid';
        return closeEndAbs;
      }
      this.htmlTitle = title;
      this.htmlPostLength = closeEndAbs;
      this.htmlPhase = 'postClose';
      return closeEndAbs;
    }
    const keep = longestHtmlClosingPrefix(combined, this.htmlLevel);
    this.htmlContent += combined.slice(0, combined.length - keep);
    this.htmlPending = keep > 0 ? combined.slice(combined.length - keep) : '';
    return -1;
  }

  private getAtxHeading(): HeadingInfo | undefined {
    if (
      this.atxCacheVersion === this.firstLineVersion &&
      this.atxCacheEnded === this.firstLineEnded
    ) {
      return this.atxCache;
    }
    const candidate = this.firstLineEnded ? `${this.firstLine}\n` : this.firstLine;
    const heading = this.firstLineHead.charCodeAt(0) === 35 ? readAtxHeading(candidate) : undefined;
    this.atxCacheVersion = this.firstLineVersion;
    this.atxCacheEnded = this.firstLineEnded;
    this.atxCache = heading ? { title: heading.title, length: heading.length } : undefined;
    return this.atxCache;
  }

  private getBoldHeading(): HeadingInfo | undefined {
    if (
      this.boldCacheVersion === this.firstLineVersion &&
      this.boldCacheEnded === this.firstLineEnded
    ) {
      return this.boldCache;
    }
    let result: HeadingInfo | undefined;
    const opening = this.firstLineHead.charCodeAt(0);
    const delimiter = opening === 42 ? '**' : opening === 95 ? '__' : '';
    if (delimiter && this.firstLineHead.charCodeAt(1) === opening) {
      const first = this.firstLine;
      let end = first.length;
      while (end > 0) {
        const code = first.charCodeAt(end - 1);
        if (code !== 32 && code !== 9) break;
        end--;
      }
      if (
        end >= 5 &&
        first.charCodeAt(end - 2) === opening &&
        first.charCodeAt(end - 1) === opening
      ) {
        const title = plainTitle(first.slice(2, end - 2));
        if (title) {
          result = {
            title,
            length: first.length + (this.firstLineEnded ? 1 : 0),
          };
        }
      }
    }
    this.boldCacheVersion = this.firstLineVersion;
    this.boldCacheEnded = this.firstLineEnded;
    this.boldCache = result;
    return result;
  }

  private getSetextHeading(): HeadingInfo | undefined {
    if (!this.firstLineEnded) return undefined;
    if (this.secondLineInvalid || !this.secondLineMarkerSeen) return undefined;
    if (this.setextTitleVersion !== this.firstLineVersion) {
      this.setextTitleVersion = this.firstLineVersion;
      this.setextTitle = plainTitle(this.firstLine);
    }
    if (!this.setextTitle) return undefined;
    return {
      title: this.setextTitle,
      length: this.firstLine.length + 1 + this.secondLineLength + (this.secondLineEnded ? 1 : 0),
    };
  }

  getHeading(): HeadingInfo | undefined {
    if (this.htmlTitle) {
      return { title: this.htmlTitle, length: this.htmlPostLength };
    }
    return this.getAtxHeading() ?? this.getSetextHeading() ?? this.getBoldHeading();
  }
}

class ReasoningParseState {
  headingDetector = new HeadingDetector();
  bodyScanner = new BodyScanner();
  private sText = '';
  sLength = 0;
  private suffixStart = 0;
  private bodyStarted = false;

  clone(): ReasoningParseState {
    const copy = new ReasoningParseState();
    Object.assign(copy, this);
    copy.headingDetector = this.headingDetector.clone();
    copy.bodyScanner = this.bodyScanner.clone();
    return copy;
  }

  feedLogical(chunk: string): void {
    if (!chunk) return;
    const oldLength = this.sLength;
    this.sText += chunk;
    this.sLength += chunk.length;
    this.headingDetector.feed(chunk);
    this.syncBody(oldLength, chunk);
  }

  private syncBody(oldLength: number, chunk: string): void {
    const heading = this.headingDetector.getHeading();
    const suffixStart = heading ? heading.length : 0;
    if (this.suffixStart !== suffixStart) {
      this.suffixStart = suffixStart;
      this.bodyScanner = new BodyScanner();
      this.bodyStarted = false;
      if (suffixStart < this.sLength) {
        this.feedBodyText(this.sText.slice(suffixStart));
      }
      return;
    }
    if (suffixStart > oldLength) {
      const skip = suffixStart - oldLength;
      if (skip < chunk.length) this.feedBodyText(chunk.slice(skip));
      return;
    }
    this.feedBodyText(chunk);
  }

  private feedBodyText(text: string): void {
    if (!text) return;
    if (!this.bodyStarted) {
      let index = 0;
      while (index < text.length && isWhitespaceCode(text.charCodeAt(index))) index++;
      if (index === text.length) return;
      this.bodyStarted = true;
      this.bodyScanner.appendBody(text.slice(index));
      return;
    }
    this.bodyScanner.appendBody(text);
  }
}

function normalizeCommittedSlice(value: string, hasContent: boolean): string {
  let normalized = value;
  if (normalized.includes(REDACTED_MARKER)) {
    normalized = normalized.replaceAll(REDACTED_MARKER, '');
  }
  if (normalized.includes('\r')) normalized = normalized.replace(/\r\n?/g, '\n');
  if (!hasContent) normalized = trimStartWhitespace(normalized);
  return normalized;
}

function suffixPartialMarkerLength(value: string): number {
  const max = Math.min(REDACTED_MARKER.length - 1, value.length);
  for (let length = max; length > 0; length--) {
    if (value.endsWith(REDACTED_MARKER.slice(0, length))) return length;
  }
  return 0;
}

function computeSafeRawEnd(value: string): number {
  const partial = suffixPartialMarkerLength(value);
  let position = value.length - partial;
  while (position > 0) {
    if (
      position >= REDACTED_MARKER.length &&
      value.charCodeAt(position - 1) === 93 &&
      value.startsWith(REDACTED_MARKER, position - REDACTED_MARKER.length)
    ) {
      position -= REDACTED_MARKER.length;
      continue;
    }
    if (isWhitespaceCode(value.charCodeAt(position - 1))) {
      position--;
      continue;
    }
    break;
  }
  return position;
}

function tentativeLogicalSuffix(value: string, safeRawEnd: number, hasContent: boolean): string {
  if (suffixPartialMarkerLength(value) === 0) return '';
  let tail = value.slice(safeRawEnd);
  if (tail.includes(REDACTED_MARKER)) tail = tail.replaceAll(REDACTED_MARKER, '');
  if (tail.includes('\r')) tail = tail.replace(/\r\n?/g, '\n');
  if (!hasContent) tail = trimStartWhitespace(tail);
  return tail;
}

type ReasoningCacheEntry = {
  text: string;
  chars: number;
  expiresAt: number;
  presentation?: ReasoningPresentation;
  summary?: ReasoningSummary;
  safeRawEnd: number;
  safeState: ReasoningParseState;
  currentState: ReasoningParseState;
};

const reasoningCache = new Map<string, ReasoningCacheEntry>();
let reasoningCacheChars = 0;
let lastEntry: ReasoningCacheEntry | undefined;

export function clearReasoningPresentationCache(): void {
  reasoningCache.clear();
  reasoningCacheChars = 0;
  lastEntry = undefined;
}

function removeCacheEntry(entry: ReasoningCacheEntry): void {
  if (reasoningCache.get(entry.text) === entry) {
    reasoningCache.delete(entry.text);
    reasoningCacheChars -= entry.chars;
  }
  if (lastEntry === entry) lastEntry = undefined;
}

function getCachedReasoningEntry(text: string, now: number): ReasoningCacheEntry | undefined {
  const entry = reasoningCache.get(text);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    removeCacheEntry(entry);
    return undefined;
  }
  reasoningCache.delete(text);
  reasoningCache.set(text, entry);
  lastEntry = entry;
  return entry;
}

function advanceEntry(entry: ReasoningCacheEntry, text: string): void {
  const safeRawEnd = computeSafeRawEnd(text);
  if (safeRawEnd > entry.safeRawEnd) {
    const normalized = normalizeCommittedSlice(
      text.slice(entry.safeRawEnd, safeRawEnd),
      entry.safeState.sLength > 0
    );
    if (normalized) entry.safeState.feedLogical(normalized);
    entry.safeRawEnd = safeRawEnd;
  }
  const tentative = tentativeLogicalSuffix(text, entry.safeRawEnd, entry.safeState.sLength > 0);
  if (tentative) {
    const current = entry.safeState.clone();
    current.feedLogical(tentative);
    entry.currentState = current;
  } else {
    entry.currentState = entry.safeState;
  }
}

function insertCacheEntry(
  entry: ReasoningCacheEntry,
  now: number
): ReasoningCacheEntry | undefined {
  if (entry.chars > REASONING_CACHE_MAX_CHARS) {
    lastEntry = undefined;
    return undefined;
  }
  entry.expiresAt = now + REASONING_CACHE_TTL_MS;
  reasoningCache.set(entry.text, entry);
  reasoningCacheChars += entry.chars;
  while (
    reasoningCache.size > REASONING_CACHE_MAX_ENTRIES ||
    reasoningCacheChars > REASONING_CACHE_MAX_CHARS
  ) {
    const oldestKey = reasoningCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = reasoningCache.get(oldestKey);
    if (!oldest) break;
    if (oldest === entry) break;
    reasoningCache.delete(oldestKey);
    reasoningCacheChars -= oldest.chars;
    if (lastEntry === oldest) lastEntry = undefined;
  }
  lastEntry = entry;
  return entry;
}

function createEntry(text: string, now: number): ReasoningCacheEntry {
  const safeState = new ReasoningParseState();
  const entry: ReasoningCacheEntry = {
    text,
    chars: text.length,
    expiresAt: now + REASONING_CACHE_TTL_MS,
    safeRawEnd: 0,
    safeState,
    currentState: safeState,
  };
  advanceEntry(entry, text);
  return insertCacheEntry(entry, now) ?? entry;
}

function growEntry(entry: ReasoningCacheEntry, text: string, now: number): ReasoningCacheEntry {
  removeCacheEntry(entry);
  entry.text = text;
  entry.chars = text.length;
  entry.expiresAt = now + REASONING_CACHE_TTL_MS;
  entry.presentation = undefined;
  entry.summary = undefined;
  advanceEntry(entry, text);
  return insertCacheEntry(entry, now) ?? entry;
}

function getOrCreateEntry(text: string, now: number): ReasoningCacheEntry {
  const exact = getCachedReasoningEntry(text, now);
  if (exact) return exact;

  const candidate = lastEntry;
  if (candidate) {
    if (candidate.expiresAt <= now) {
      removeCacheEntry(candidate);
    } else if (text.length > candidate.text.length && text.startsWith(candidate.text)) {
      return growEntry(candidate, text, now);
    }
  }
  return createEntry(text, now);
}

function refreshEntryOutputs(
  entry: ReasoningCacheEntry,
  now: number,
  patch: Pick<ReasoningCacheEntry, 'presentation' | 'summary'>
): void {
  Object.assign(entry, patch);
  if (reasoningCache.get(entry.text) !== entry) return;
  entry.expiresAt = now + REASONING_CACHE_TTL_MS;
  reasoningCache.delete(entry.text);
  reasoningCache.set(entry.text, entry);
  lastEntry = entry;
}

export function getReasoningPresentation(text: string): ReasoningPresentation {
  const now = Date.now();
  const entry = getOrCreateEntry(text, now);
  if (entry.presentation) return entry.presentation;

  const heading = entry.currentState.headingDetector.getHeading();
  const body = entry.currentState.bodyScanner.materialize();
  const presentation: ReasoningPresentation = heading ? { title: heading.title, body } : { body };
  const summary = entry.summary ?? {
    title: presentation.title,
    hasBody: presentation.body.length > 0,
  };
  refreshEntryOutputs(entry, now, { presentation, summary });
  return presentation;
}

export function getReasoningSummary(text: string): ReasoningSummary {
  const now = Date.now();
  const entry = getOrCreateEntry(text, now);
  if (entry.summary) return entry.summary;
  if (entry.presentation) {
    const summary: ReasoningSummary = {
      title: entry.presentation.title,
      hasBody: entry.presentation.body.length > 0,
    };
    refreshEntryOutputs(entry, now, { summary });
    return summary;
  }

  const heading = entry.currentState.headingDetector.getHeading();
  const summary: ReasoningSummary = {
    title: heading?.title,
    hasBody: entry.currentState.bodyScanner.hasVisible(),
  };
  refreshEntryOutputs(entry, now, { summary });
  return summary;
}
