import {
  PYLON_ALLOWED_CUSTOM_FIELD_KEYS,
  PYLON_BODY_MAX_CHARS,
  PYLON_MESSAGE_MAX_CHARS,
  PYLON_TITLE_MAX_CHARS,
  type PylonAuthorRole,
  type PylonIssueProjection,
  type PylonMessageProjection,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import { PROVIDER_TOKEN_PATTERN_SOURCES } from '../../../../packages/app-shared/src/credential-keys';
import { projectText } from '../sentry/project';

// Pylon issues and messages are customer-authored support text, so the proxy is the PII
// boundary: every structured identity field (requester, assignee, account, team, email headers,
// links, attachment URLs, portal titles) is dropped by construction, free-form custom fields are
// dropped except for the allowlisted keys in PYLON_ALLOWED_CUSTOM_FIELD_KEYS, and title, body,
// and message HTML are HTML-stripped, scrubbed, and length-capped via projectPylonHtml. Short
// metadata (state, source, type, tags, allowlisted custom fields) is entity-decoded,
// format-character-stripped, scrubbed, and length-capped via projectMeta without HTML stripping.
// Every scan below is linear in its (already capped) input: no nested quantifiers, bounded
// repetitions, and indexOf-driven loops only.

/** Upper bound for normalized plain-text conversion and scrubbing; projections keep ≤4,000 chars. */
const RAW_TEXT_MAX_CHARS = 64 * 1024;
const MAX_TAGS = 50;
const TAG_MAX_CHARS = 100;
const CUSTOM_FIELD_MAX_CHARS = 200;
const META_MAX_CHARS = 64;

/** Block elements: a closing tag ends a line, an opening tag separates words. */
const BLOCK_TAGS: Readonly<Record<string, true>> = {
  p: true,
  div: true,
  li: true,
  ul: true,
  ol: true,
  tr: true,
  table: true,
  blockquote: true,
  pre: true,
  h1: true,
  h2: true,
  h3: true,
  h4: true,
  h5: true,
  h6: true,
};
/** Table and definition cells: both tags separate words so a label never glues to a value. */
const CELL_TAGS: Readonly<Record<string, true>> = { td: true, th: true, dt: true, dd: true };
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  commat: '@',
  period: '.',
  // Invisible format characters decode to nothing (see `FORMAT_CHAR_RE`).
  shy: '',
  zwnj: '',
  zwj: '',
  lrm: '',
  rlm: '',
  zerowidthspace: '',
  nobreak: '',
};
// HTML5 also decodes numeric references without the trailing `;` (`&#64corp`). Names are
// looked up lowercased, so `&ZeroWidthSpace;` hits `zerowidthspace`.
const ENTITY_RE = /&(?:#(\d{1,7});?|#[xX]([0-9a-fA-F]{1,6});?|([A-Za-z]{2,16});)/g;
// Unicode format characters (soft hyphen, zero-width space/joiners, word joiner, BOM, bidi
// marks and controls): invisible glue that would split an email or key into pieces the scrubber
// no longer recognises, so they are removed, not spaced.
const FORMAT_CHAR_RE = /\p{Cf}/gu;

/** Cuts `value` to `max` chars, then back to the last whitespace so no token is split. */
function capRaw(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const lastSpace = Math.max(cut.lastIndexOf(' '), cut.lastIndexOf('\n'), cut.lastIndexOf('\t'));
  return lastSpace === -1 ? '' : cut.slice(0, lastSpace);
}

/** ASCII-only case-insensitive prefix match without allocating a lowercased copy of the source. */
function matchesAsciiCI(source: string, index: number, lowerNeedle: string, end: number): boolean {
  if (index + lowerNeedle.length > end) return false;
  for (let offset = 0; offset < lowerNeedle.length; offset += 1) {
    let code = source.charCodeAt(index + offset);
    if (code >= 65 && code <= 90) code += 32;
    if (code !== lowerNeedle.charCodeAt(offset)) return false;
  }
  return true;
}

/** Index of the next ASCII case-insensitive `needle` in `[from, end)`, or `-1`. */
function indexOfAsciiCI(source: string, lowerNeedle: string, from: number, end: number): number {
  if (lowerNeedle.length === 0 || from >= end) return -1;
  const lowerFirst = lowerNeedle[0];
  const firstCode = lowerFirst.charCodeAt(0);
  const upperFirst = firstCode >= 97 && firstCode <= 122 ? String.fromCharCode(firstCode - 32) : '';
  let index = from;
  for (;;) {
    const lowerIndex = source.indexOf(lowerFirst, index);
    const upperIndex = upperFirst === '' ? -1 : source.indexOf(upperFirst, index);
    if (lowerIndex === -1) index = upperIndex;
    else if (upperIndex === -1) index = lowerIndex;
    else index = Math.min(lowerIndex, upperIndex);
    if (index === -1 || index >= end) return -1;
    if (matchesAsciiCI(source, index, lowerNeedle, end)) return index;
    index += 1;
  }
}

/** Raw text block name when `<script`/`<style` starts at `index`. */
function rawBlockNameAt(source: string, index: number, end: number): 'script' | 'style' | null {
  if (matchesAsciiCI(source, index, '<script', end)) return 'script';
  if (matchesAsciiCI(source, index, '<style', end)) return 'style';
  return null;
}

/** Index of the first raw text block opener in `[from, before)`, or `-1`. */
function findRawBlockOpenBetween(source: string, from: number, before: number): number {
  if (before <= from) return -1;
  const script = indexOfAsciiCI(source, '<script', from, before);
  const style = indexOfAsciiCI(source, '<style', from, before);
  if (script === -1) return style;
  if (style === -1) return script;
  return Math.min(script, style);
}

/**
 * Materializes the source with every raw text block replaced by a space. Only used when a raw
 * block is nested inside a tag or comment, where the pre-pass can change how that construct
 * parses; ordinary top-level blocks are skipped inline without copying the source.
 */
function stripRawTextBlocksExact(source: string, end: number): string {
  const chunks: string[] = [];
  let copiedUntil = 0;
  // Cache both next-opener indices until passed so an absent tag type is never rescanned.
  let nextScript = indexOfAsciiCI(source, '<script', 0, end);
  let nextStyle = indexOfAsciiCI(source, '<style', 0, end);
  for (;;) {
    if (nextScript !== -1 && nextScript < copiedUntil) {
      nextScript = indexOfAsciiCI(source, '<script', copiedUntil, end);
    }
    if (nextStyle !== -1 && nextStyle < copiedUntil) {
      nextStyle = indexOfAsciiCI(source, '<style', copiedUntil, end);
    }
    const isScript = nextScript !== -1 && (nextStyle === -1 || nextScript < nextStyle);
    const raw = isScript ? nextScript : nextStyle;
    if (raw === -1) break;
    chunks.push(source.slice(copiedUntil, raw));
    const close = indexOfAsciiCI(source, isScript ? '</script' : '</style', raw, end);
    const closeEnd = close === -1 ? -1 : source.indexOf('>', close);
    if (closeEnd === -1 || closeEnd >= end) {
      copiedUntil = end;
      break;
    }
    copiedUntil = closeEnd + 1;
  }
  chunks.push(source.slice(copiedUntil, end));
  return chunks.join(' ');
}

function decodeEntities(text: string): string {
  if (text.indexOf('&') === -1) return text;
  ENTITY_RE.lastIndex = 0;
  return text.replace(ENTITY_RE, (match, dec?: string, hex?: string, name?: string) => {
    if (name !== undefined) {
      const lower = name.toLowerCase();
      return Object.hasOwn(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower] : match;
    }
    const code = dec !== undefined ? Number(dec) : Number.parseInt(hex ?? '', 16);
    if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) return ' ';
    if (code >= 0xd800 && code <= 0xdfff) return ' ';
    // Control characters decode to a space so entity-encoded terminal escapes stay inert.
    if (code < 0x20 && code !== 0x0a) return ' ';
    return String.fromCodePoint(code);
  });
}

function isAsciiWhitespace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\f' || char === '\r';
}

function isAsciiLetter(char: string | undefined): boolean {
  if (char === undefined) return false;
  const code = char.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagStartCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 47 ||
    code === 33 ||
    code === 63
  );
}

function isTagNameCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
}

const TAG_NAME = 0;
const BEFORE_ATTR_NAME = 1;
const ATTR_NAME = 2;
const AFTER_ATTR_NAME = 3;
const BEFORE_ATTR_VALUE = 4;
const DOUBLE_QUOTED_VALUE = 5;
const SINGLE_QUOTED_VALUE = 6;
const AFTER_QUOTED_VALUE = 7;
const UNQUOTED_VALUE = 8;
const SELF_CLOSING = 9;

/**
 * The index just past the `>` closing the tag opened at `open`, following HTML5 tag attribute
 * tokenization so `>` inside a quoted attribute value (`title="a > b"`) is skipped while bare
 * quotes in names and unquoted values (`<img alt=Jane's>`) stay literal; `-1` when no closing
 * `>` exists. Declarations, processing instructions, and bogus end tags close at the first `>`.
 * One forward scan.
 */
function tagEnd(source: string, open: number, limit = source.length): number {
  const first = source[open + 1];
  const isEndTag = first === '/';
  const endTagNext = open + 2 < limit ? source[open + 2] : undefined;
  if (first === '!' || first === '?' || (isEndTag && !isAsciiLetter(endTagNext))) {
    const close = source.indexOf('>', open + 2);
    return close === -1 || close >= limit ? -1 : close + 1;
  }
  let state = TAG_NAME;
  let i = isEndTag ? open + 2 : open + 1;
  while (i < limit) {
    const char = source[i];
    switch (state) {
      case TAG_NAME:
        if (char === '>') return i + 1;
        if (char === '/') {
          state = SELF_CLOSING;
          i += 1;
        } else if (isAsciiWhitespace(char)) {
          state = BEFORE_ATTR_NAME;
          i += 1;
        } else {
          i += 1;
        }
        break;
      case BEFORE_ATTR_NAME:
        if (char === '>') return i + 1;
        if (char === '/') {
          state = SELF_CLOSING;
          i += 1;
        } else if (isAsciiWhitespace(char)) {
          i += 1;
        } else {
          state = ATTR_NAME;
          i += 1;
        }
        break;
      case ATTR_NAME:
        if (char === '>') return i + 1;
        if (char === '/') {
          state = SELF_CLOSING;
          i += 1;
        } else if (char === '=') {
          state = BEFORE_ATTR_VALUE;
          i += 1;
        } else if (isAsciiWhitespace(char)) {
          state = AFTER_ATTR_NAME;
          i += 1;
        } else {
          i += 1;
        }
        break;
      case AFTER_ATTR_NAME:
        if (char === '>') return i + 1;
        if (char === '/') {
          state = SELF_CLOSING;
          i += 1;
        } else if (char === '=') {
          state = BEFORE_ATTR_VALUE;
          i += 1;
        } else if (isAsciiWhitespace(char)) {
          i += 1;
        } else {
          state = BEFORE_ATTR_NAME;
        }
        break;
      case BEFORE_ATTR_VALUE:
        if (char === '"') {
          state = DOUBLE_QUOTED_VALUE;
          i += 1;
        } else if (char === "'") {
          state = SINGLE_QUOTED_VALUE;
          i += 1;
        } else if (char === '>') {
          return i + 1;
        } else if (isAsciiWhitespace(char)) {
          i += 1;
        } else {
          state = UNQUOTED_VALUE;
          i += 1;
        }
        break;
      case DOUBLE_QUOTED_VALUE:
        if (char === '"') state = AFTER_QUOTED_VALUE;
        i += 1;
        break;
      case SINGLE_QUOTED_VALUE:
        if (char === "'") state = AFTER_QUOTED_VALUE;
        i += 1;
        break;
      case AFTER_QUOTED_VALUE:
        if (char === '>') return i + 1;
        if (char === '/') {
          state = SELF_CLOSING;
          i += 1;
        } else if (isAsciiWhitespace(char)) {
          state = BEFORE_ATTR_NAME;
          i += 1;
        } else {
          state = BEFORE_ATTR_NAME;
        }
        break;
      case UNQUOTED_VALUE:
        if (char === '>') return i + 1;
        if (isAsciiWhitespace(char)) state = BEFORE_ATTR_NAME;
        i += 1;
        break;
      case SELF_CLOSING:
        if (char === '>') return i + 1;
        state = BEFORE_ATTR_NAME;
        break;
    }
  }
  return -1;
}

const FORMAT_CHAR_ONE_RE = /\p{Cf}/u;
const ASCII_WHITESPACE_CHAR_RE = /^[ \t\f\v\u00a0]$/;

/** Streaming equivalent of the post-conversion whitespace/CRLF/Cf normalization pipeline. */
class NormalizedTextSink {
  private parts: string[] = [];
  private buffer = '';
  private lengthCount = 0;
  private started = false;
  private pendingSpace = false;
  private newlineRun = 0;
  private skipLF = false;
  private pendingHigh = '';

  get length(): number {
    return this.lengthCount;
  }

  feedChar(char: string): void {
    if (char.length === 1 && char.charCodeAt(0) < 0x80) {
      // No ASCII code point is a Unicode format character (the lowest Cf is U+00AD), so
      // BMP ASCII always takes the allocation-free path.
      this.feedAsciiCode(char.charCodeAt(0));
      return;
    }
    // Drop format characters without breaking a surrogate pair around them: a high surrogate
    // followed by a removed Cf (or zero-output markup) and then a low surrogate must still be
    // tested together as the astral code point it becomes in the assembled output.
    if (FORMAT_CHAR_ONE_RE.test(char)) return;
    if (this.pendingHigh !== '') {
      if (char.length === 1) {
        const low = char.charCodeAt(0);
        if (low >= 0xdc00 && low <= 0xdfff) {
          const pair = this.pendingHigh + char;
          this.pendingHigh = '';
          if (FORMAT_CHAR_ONE_RE.test(pair)) return;
          this.feedCodePoint(pair);
          return;
        }
      }
      const high = this.pendingHigh;
      this.pendingHigh = '';
      this.feedCodePoint(high);
    }
    if (char.length === 1) {
      const code = char.charCodeAt(0);
      if (code >= 0xd800 && code <= 0xdbff) {
        this.pendingHigh = char;
        return;
      }
    }
    this.feedCodePoint(char);
  }

  /**
   * Appends a prefix of printable ASCII `run` without reaching `limit` (when provided), using
   * the same whitespace/space/state transitions as feeding the characters one by one. Returns
   * the number of characters consumed; `0` leaves the sink untouched.
   */
  feedAsciiWord(run: string, limit?: number): number {
    const runLength = run.length;
    if (runLength === 0) return 0;
    let count = runLength;
    const hasPendingHigh = this.pendingHigh !== '';
    const spaceBeforeHigh = this.pendingSpace;
    if (limit !== undefined) {
      let projected = this.lengthCount;
      if (hasPendingHigh) {
        projected += (spaceBeforeHigh ? 1 : 0) + 1;
      }
      if (!hasPendingHigh && this.pendingSpace) projected += 1;
      const room = limit - projected;
      count = room <= 0 ? 0 : Math.min(runLength, room - 1);
      if (count <= 0) return 0;
    }
    if (hasPendingHigh) {
      const high = this.pendingHigh;
      this.pendingHigh = '';
      this.feedCodePoint(high);
    }
    this.skipLF = false;
    if (this.pendingSpace) {
      this.append(' ');
      this.pendingSpace = false;
    }
    this.started = true;
    this.newlineRun = 0;
    this.append(count === runLength ? run : run.slice(0, count));
    return count;
  }

  private feedAsciiCode(code: number): void {
    if (this.pendingHigh !== '') {
      const high = this.pendingHigh;
      this.pendingHigh = '';
      this.feedCodePoint(high);
    }
    if (code === 13) {
      this.skipLF = true;
      this.pendingSpace = false;
      if (!this.started || this.newlineRun >= 2) return;
      this.append('\n');
      this.newlineRun += 1;
      return;
    }
    if (code === 10) {
      if (this.skipLF) {
        this.skipLF = false;
        return;
      }
      this.skipLF = false;
      this.pendingSpace = false;
      if (!this.started || this.newlineRun >= 2) return;
      this.append('\n');
      this.newlineRun += 1;
      return;
    }
    this.skipLF = false;
    if (code === 32 || code === 9 || code === 11 || code === 12) {
      if (!this.started || this.newlineRun > 0) return;
      this.pendingSpace = true;
      return;
    }
    if (this.pendingSpace) {
      this.append(' ');
      this.pendingSpace = false;
    }
    this.started = true;
    this.newlineRun = 0;
    this.append(String.fromCharCode(code));
  }

  private feedCodePoint(char: string): void {
    if (char === '\r') {
      char = '\n';
      this.skipLF = true;
    } else if (char === '\n' && this.skipLF) {
      this.skipLF = false;
      return;
    } else {
      this.skipLF = false;
    }
    if (ASCII_WHITESPACE_CHAR_RE.test(char)) {
      if (!this.started || this.newlineRun > 0) return;
      this.pendingSpace = true;
      return;
    }
    if (char === '\n') {
      this.pendingSpace = false;
      if (!this.started || this.newlineRun >= 2) return;
      this.append('\n');
      this.newlineRun += 1;
      return;
    }
    if (!this.started && /\s/.test(char)) return;
    if (this.pendingSpace) {
      this.append(' ');
      this.pendingSpace = false;
    }
    this.started = true;
    this.newlineRun = 0;
    this.append(char);
  }

  snapshot(): string {
    const buffered = this.parts.length === 0 ? this.buffer : this.parts.join('') + this.buffer;
    if (this.pendingHigh === '') return buffered.trim();
    return (buffered + (this.pendingSpace ? ' ' : '') + this.pendingHigh).trim();
  }

  private append(value: string): void {
    this.buffer += value;
    this.lengthCount += value.length;
    if (this.buffer.length >= 512) {
      this.parts.push(this.buffer);
      this.buffer = '';
    }
  }
}

type EntityClass = { kind: 'match'; length: number } | { kind: 'none' } | { kind: 'incomplete' };

function isAsciiDigit(char: string | undefined): boolean {
  if (char === undefined) return false;
  const code = char.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isAsciiHexDigit(char: string | undefined): boolean {
  if (char === undefined) return false;
  const code = char.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function classifyEntityDigits(
  source: string,
  start: number,
  maxDigits: number,
  hex: boolean,
  atEnd: boolean
): EntityClass {
  let index = start;
  while (
    index < source.length &&
    index - start < maxDigits &&
    (hex ? isAsciiHexDigit(source[index]) : isAsciiDigit(source[index]))
  ) {
    index += 1;
  }
  if (index === start) {
    return index === source.length && !atEnd ? { kind: 'incomplete' } : { kind: 'none' };
  }
  if (index === source.length) {
    return atEnd ? { kind: 'match', length: index } : { kind: 'incomplete' };
  }
  if (source[index] === ';') return { kind: 'match', length: index + 1 };
  return { kind: 'match', length: index };
}

function classifyEntity(source: string, atEnd: boolean): EntityClass {
  if (source.length === 1) return atEnd ? { kind: 'none' } : { kind: 'incomplete' };
  const marker = source[1];
  if (marker === '#') {
    if (source.length === 2) return atEnd ? { kind: 'none' } : { kind: 'incomplete' };
    const hexMarker = source[2];
    if (hexMarker === 'x' || hexMarker === 'X') {
      if (source.length === 3) return atEnd ? { kind: 'none' } : { kind: 'incomplete' };
      return classifyEntityDigits(source, 3, 6, true, atEnd);
    }
    return classifyEntityDigits(source, 2, 7, false, atEnd);
  }
  if (!isAsciiLetter(marker)) return { kind: 'none' };
  let index = 1;
  while (index < source.length && index - 1 < 16 && isAsciiLetter(source[index])) index += 1;
  const letters = index - 1;
  if (index === source.length) {
    if (atEnd) return { kind: 'none' };
    return letters <= 16 ? { kind: 'incomplete' } : { kind: 'none' };
  }
  if (letters < 2) return { kind: 'none' };
  return source[index] === ';' ? { kind: 'match', length: index + 1 } : { kind: 'none' };
}

function decodeEntityMatch(match: string): string {
  if (match[1] === '#') {
    const hex = match[2] === 'x' || match[2] === 'X';
    const digits = match.slice(hex ? 3 : 2).replace(/;$/, '');
    const code = hex ? Number.parseInt(digits, 16) : Number(digits);
    if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) return ' ';
    if (code >= 0xd800 && code <= 0xdfff) return ' ';
    if (code < 0x20 && code !== 0x0a) return ' ';
    return String.fromCodePoint(code);
  }
  const lower = match.slice(1, -1).toLowerCase();
  return Object.hasOwn(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower] : match;
}

const PYLON_BOUNDARY_MARGIN = 512;
const PYLON_TAIL_GUARD = 256;
const PYLON_TOKEN_CONTINUATION_MAX = 512;

function isTokenSeparator(char: string): boolean {
  return (
    char === ' ' ||
    char === '\t' ||
    char === '\n' ||
    char === '\r' ||
    char === '\f' ||
    char === '\v' ||
    char === '\u00a0'
  );
}

interface HtmlConversion {
  text: string;
  scannedChars: number;
  stoppedEarly: boolean;
  tokenTruncated: boolean;
}

/**
 * Resumable single-pass HTML to normalized plain text over `[0, end)`. When `limit` is set,
 * conversion stops after emitting enough plain text at a token boundary (with a bounded
 * continuation measured in emitted characters for long tokens), skipping markup, CSS,
 * comments, and format characters for free. A later `run` with a larger limit continues from
 * the saved position and sink state, so widening a budget does not rescan an already-scanned
 * prefix, except when a raw text block nested inside a comment, unclosed tag, or tag triggers
 * the one-time `restartWithStripped`/`resetWithStripped` fallback (which resets `pos` to 0,
 * clears sink/pending/entity state, disables `allowFallback`, and rescans once over the
 * stripped copy). Format characters are matched after adjacent surrogate halves are paired,
 * even when zero-output markup or an empty entity sits between them.
 */
class HtmlConverter {
  private source: string;
  private end: number;
  private pos = 0;
  private sink = new NormalizedTextSink();
  private entity = '';
  private pending = '';
  private allowFallback: boolean;
  private atEnd = false;
  private scannedTotal = 0;

  constructor(source: string, end = source.length, allowFallback = true) {
    this.source = source;
    this.end = end;
    this.allowFallback = allowFallback;
  }

  private advance(nextPos: number): void {
    if (nextPos > this.pos) this.scannedTotal += nextPos - this.pos;
    this.pos = nextPos;
  }

  private resetWithStripped(stripped: string): void {
    this.source = stripped;
    this.end = stripped.length;
    this.pos = 0;
    this.sink = new NormalizedTextSink();
    this.entity = '';
    this.pending = '';
    this.allowFallback = false;
    this.atEnd = false;
  }

  run(limit?: number): HtmlConversion {
    const startScanned = this.scannedTotal;
    let finishing = limit !== undefined && this.sink.length >= limit;
    let continued = 0;
    let stopped = false;
    let tokenTruncated = false;

    const drainPending = (atEnd: boolean): void => {
      const pending = this.pending;
      const pendingLength = pending.length;
      let pendingOffset = 0;
      while (!stopped && pendingOffset < pendingLength) {
        const first = pending.charCodeAt(pendingOffset);
        if (!atEnd && first >= 0xd800 && first <= 0xdbff && pendingLength - pendingOffset === 1) {
          // Wait for the next character: it may complete an astral code point (e.g. a Cf
          // character split by a zero-output tag, comment, or empty entity).
          this.pending = pending.slice(pendingOffset);
          return;
        }
        let charEnd = 1;
        if (first >= 0xd800 && first <= 0xdbff && pendingLength - pendingOffset > 1) {
          const low = pending.charCodeAt(pendingOffset + 1);
          if (low >= 0xdc00 && low <= 0xdfff) charEnd = 2;
        }
        const char =
          charEnd === 1 ? pending[pendingOffset] : pending.slice(pendingOffset, pendingOffset + 2);
        if (finishing) {
          if (isTokenSeparator(char)) {
            stopped = true;
            this.pending = pendingOffset >= pendingLength ? '' : pending.slice(pendingOffset);
            return;
          }
          if (FORMAT_CHAR_ONE_RE.test(char)) {
            pendingOffset += charEnd;
            this.sink.feedChar(char);
            continue;
          }
          if (continued >= PYLON_TOKEN_CONTINUATION_MAX) {
            tokenTruncated = true;
            stopped = true;
            this.pending = pendingOffset >= pendingLength ? '' : pending.slice(pendingOffset);
            return;
          }
          continued += 1;
          pendingOffset += charEnd;
          this.sink.feedChar(char);
          continue;
        }
        pendingOffset += charEnd;
        this.sink.feedChar(char);
        if (limit !== undefined && this.sink.length >= limit) {
          finishing = true;
          continued = 0;
        }
      }
      this.pending =
        pendingOffset >= pendingLength
          ? ''
          : pendingOffset > 0
            ? pending.slice(pendingOffset)
            : pending;
    };

    const drainEntity = (atEnd: boolean): void => {
      while (!stopped && this.entity.length > 0) {
        if (this.entity[0] !== '&') {
          const next = this.entity.indexOf('&', 1);
          const take = next === -1 ? this.entity.length : next;
          const chunk = this.entity.slice(0, take);
          this.entity = this.entity.slice(take);
          this.pending += chunk;
          drainPending(atEnd);
          continue;
        }
        const classification = classifyEntity(this.entity, atEnd);
        if (classification.kind === 'incomplete') return;
        if (classification.kind === 'none') {
          this.entity = this.entity.slice(1);
          this.pending += '&';
          drainPending(atEnd);
          continue;
        }
        const match = this.entity.slice(0, classification.length);
        this.entity = this.entity.slice(classification.length);
        this.pending += decodeEntityMatch(match);
        drainPending(atEnd);
      }
    };

    const feedRawChar = (char: string): void => {
      if (this.entity.length === 0) {
        if (char === '&') {
          this.entity = '&';
          return;
        }
        this.pending += char;
        drainPending(this.atEnd);
        return;
      }
      this.entity += char;
      drainEntity(false);
    };

    const restartWithStripped = (): void => {
      const stripped = stripRawTextBlocksExact(this.source, this.end);
      this.resetWithStripped(stripped);
      finishing = limit !== undefined && this.sink.length >= limit;
      continued = 0;
      stopped = false;
      tokenTruncated = false;
    };

    // Resume any character left pending by the previous budget stop before scanning more.
    drainPending(this.atEnd);
    if (!stopped && this.entity.length > 0) drainEntity(this.atEnd);

    while (!stopped && this.pos < this.end) {
      const source = this.source;
      const pos = this.pos;
      const char = source[pos];
      if (char === '<') {
        const rawBlock = rawBlockNameAt(source, pos, this.end);
        if (rawBlock !== null) {
          const close = indexOfAsciiCI(
            source,
            rawBlock === 'script' ? '</script' : '</style',
            pos,
            this.end
          );
          if (close === -1) {
            this.advance(this.end);
          } else {
            const closeEnd = source.indexOf('>', close);
            this.advance(closeEnd === -1 || closeEnd >= this.end ? this.end : closeEnd + 1);
          }
          feedRawChar(' ');
          continue;
        }
        if (pos + 4 <= this.end && source.startsWith('<!--', pos)) {
          const commentEnd = source.indexOf('-->', pos + 4);
          // An unclosed comment hides the rest of the text, as it does in a browser.
          if (commentEnd === -1 || commentEnd + 3 > this.end) {
            this.advance(this.end);
            break;
          }
          if (this.allowFallback && findRawBlockOpenBetween(source, pos + 4, commentEnd) !== -1) {
            restartWithStripped();
            continue;
          }
          this.advance(commentEnd + 3);
          continue;
        }
        // Only `<` followed by a tag-name start opens a tag; `a < b` keeps its literal `<`.
        const nextCode = pos + 1 < this.end ? source.charCodeAt(pos + 1) : -1;
        if (nextCode === -1 || !isTagStartCode(nextCode)) {
          this.advance(pos + 1);
          feedRawChar('<');
          continue;
        }
        const close = tagEnd(source, pos, this.end);
        if (close === -1) {
          // A raw text block nested inside a tag can change quote parsing so the tag has no
          // closing `>`; mirror the pre-pass strip before failing closed.
          if (this.allowFallback && findRawBlockOpenBetween(source, pos + 1, this.end) !== -1) {
            restartWithStripped();
            continue;
          }
          // An unclosed tag (including an unclosed quoted attribute) is discarded with the rest
          // of the input, matching HTML5 EOF tag handling so raw markup cannot leak.
          this.advance(this.end);
          break;
        }
        if (this.allowFallback && findRawBlockOpenBetween(source, pos + 1, close) !== -1) {
          restartWithStripped();
          continue;
        }
        const closing = source[pos + 1] === '/';
        const nameStart = closing ? pos + 2 : pos + 1;
        let nameEnd = nameStart;
        while (nameEnd < close && isTagNameCode(source.charCodeAt(nameEnd))) nameEnd += 1;
        const name = source.slice(nameStart, nameEnd).toLowerCase();
        this.advance(close);
        // Inline tags (`<b>`, `<a>`, `<span>`) vanish so `<b>x</b>,` stays `x,`.
        if (name === 'br' || name === 'hr') feedRawChar('\n');
        else if (Object.hasOwn(BLOCK_TAGS, name)) feedRawChar(closing ? '\n' : ' ');
        else if (Object.hasOwn(CELL_TAGS, name)) feedRawChar(' ');
        continue;
      }
      const code = source.charCodeAt(pos);
      if (
        !finishing &&
        this.pending.length === 0 &&
        this.entity.length === 0 &&
        code >= 0x21 &&
        code <= 0x7e &&
        code !== 60 &&
        code !== 38
      ) {
        let runEnd = pos + 1;
        while (runEnd < this.end) {
          const runCode = source.charCodeAt(runEnd);
          if (runCode < 0x21 || runCode > 0x7e || runCode === 60 || runCode === 38) {
            break;
          }
          runEnd += 1;
        }
        if (limit !== undefined) {
          const remaining = limit - this.sink.length;
          if (runEnd - pos > remaining) runEnd = pos + remaining;
        }
        const consumed = this.sink.feedAsciiWord(source.slice(pos, runEnd), limit);
        if (consumed > 0) {
          this.advance(pos + consumed);
          continue;
        }
      }
      this.advance(pos + 1);
      feedRawChar(char);
    }
    if (!stopped && this.pos >= this.end) {
      this.atEnd = true;
      if (this.entity.length > 0) drainEntity(true);
      if (!stopped && this.pending.length > 0) drainPending(true);
    }
    const text = this.sink.snapshot();
    return {
      text,
      scannedChars: this.scannedTotal - startScanned,
      stoppedEarly: stopped,
      tokenTruncated,
    };
  }
}

/**
 * Pure HTML to plain text: drops `<script>`/`<style>` blocks, comments, and every tag, turns
 * block tags into newlines and cells into spaces, decodes the common named and numeric
 * entities, removes format characters, and collapses whitespace. Every character is visited a
 * bounded number of times: an unclosed comment or tag ends the scan instead of rescanning.
 */
export function htmlToText(html: string): string {
  return new HtmlConverter(html).run().text;
}

const PYLON_HOST_RE = /usepylon\.com/gi;
const PYLON_HOST_CHECK_RE = /usepylon\.com/i;

/**
 * Every `usepylon.com` URL or host reference (app, portal, attachment links) whole. Matches run
 * case-insensitively on `text` itself, so every index slices the same string it came from.
 */
function redactPylonUrls(text: string): string {
  if (!PYLON_HOST_CHECK_RE.test(text)) return text;
  const host = PYLON_HOST_RE;
  host.lastIndex = 0;
  const chunks: string[] = [];
  let copiedUntil = 0;
  for (let match = host.exec(text); match !== null; match = host.exec(text)) {
    let start = match.index;
    const floor = Math.max(copiedUntil, start - 256);
    while (start > floor && /[A-Za-z0-9.:/_-]/.test(text[start - 1])) start -= 1;
    let end = host.lastIndex;
    while (end < text.length && !/[\s<>"'`)\]}]/.test(text[end])) end += 1;
    chunks.push(text.slice(copiedUntil, start), '[pylon-url]');
    copiedUntil = end;
    host.lastIndex = end;
  }
  if (chunks.length === 0) return text;
  chunks.push(text.slice(copiedUntil));
  return chunks.join('');
}

// Third-party provider credentials customers paste while debugging BYOK setups. The canonical
// shared sources cover the common providers, and Pylon adds its BYOK-only prefixes. Leading word
// boundaries are replaced with a non-alphanumeric lookbehind so underscore-adjacent keys still
// scrub while trailing boundaries inside shared patterns remain intact. The canonical `jwt`
// source is excluded: `projectText` already redacts JWTs with a linear scanner, and running its
// unbounded body under this lookbehind would backtrack quadratically on underscore-separated
// `eyJ` runs.
const PYLON_BYOK_KEY_SOURCES = [
  'gsk_[A-Za-z0-9]{20,128}',
  'xai-[A-Za-z0-9]{20,128}',
  'hf_[A-Za-z0-9]{20,128}',
];
const PROVIDER_KEY_RE = new RegExp(
  `(?<![A-Za-z0-9])(?:${[
    ...Object.entries(PROVIDER_TOKEN_PATTERN_SOURCES)
      .filter(([name]) => name !== 'jwt')
      .map(([, source]) => source.replace(/^\\b/, '')),
    ...PYLON_BYOK_KEY_SOURCES,
  ].join('|')})`,
  'g'
);
const IBAN_RE = /(?<![A-Z0-9])[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}[ ]?[A-Z0-9]{1,4}\b/g;
// A maximal run of digit groups joined by single spaces or hyphens. No trailing condition, so
// the match never backtracks: linear in the text.
const DIGIT_RUN_RE = /\d(?:[ -]?\d)*/g;
const DIGIT_GROUP_RE = /\d+/g;
const CARD_MIN_DIGITS = 13;
const CARD_MAX_DIGITS = 19;

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = digits.charCodeAt(i) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

/**
 * Replaces every Luhn-valid card number inside one digit run with `[card]`. Card numbers sit
 * next to unrelated digits (`4242… 12/26 123`, `#1 4242…`, `1234 5676 4111…`), so every start
 * group computes its longest Luhn-valid 13-19 digit span and overlapping spans are merged into
 * one union before redacting. Each start examines at most 19 groups, so the pass stays linear.
 */
function redactCardsInRun(run: string): string {
  const groups: { start: number; end: number; digits: string }[] = [];
  DIGIT_GROUP_RE.lastIndex = 0;
  for (let match = DIGIT_GROUP_RE.exec(run); match !== null; match = DIGIT_GROUP_RE.exec(run)) {
    groups.push({ start: match.index, end: DIGIT_GROUP_RE.lastIndex, digits: match[0] });
  }
  const spans: { start: number; end: number }[] = [];
  for (let index = 0; index < groups.length; index += 1) {
    let digits = '';
    let found = -1;
    for (let last = index; last < groups.length; last += 1) {
      digits += groups[last].digits;
      if (digits.length > CARD_MAX_DIGITS) break;
      if (digits.length >= CARD_MIN_DIGITS && passesLuhn(digits)) found = last;
    }
    if (found === -1) continue;
    const start = groups[index].start;
    const end = groups[found].end;
    const prev = spans[spans.length - 1];
    if (prev !== undefined && start <= prev.end) {
      if (end > prev.end) prev.end = end;
    } else {
      spans.push({ start, end });
    }
  }
  if (spans.length === 0) return run;
  let out = '';
  let copiedUntil = 0;
  for (const span of spans) {
    out += `${run.slice(copiedUntil, span.start)}[card]`;
    copiedUntil = span.end;
  }
  return out + run.slice(copiedUntil);
}

function redactCards(text: string): string {
  return text.replace(DIGIT_RUN_RE, run =>
    run.length < CARD_MIN_DIGITS ? run : redactCardsInRun(run)
  );
}

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const KILO_SESSION_RE = /\bses_[A-Za-z0-9]{6,64}\b/g;
// Stripe object IDs; the body must contain a digit so prose like `in_progress` survives.
const STRIPE_ID_RE =
  /\b(?:cus|sub|pi|in|ch|pm|seti|cs|si|re|evt|acct|tok|card|src)_(?=[A-Za-z0-9_]{0,64}\d)[A-Za-z0-9_]{8,64}\b/g;
const RECEIPT_ID_RE = /#\d{3,6}-\d{3,6}(?:-\d{1,6})?\b/g;
const INVOICE_REF_RE =
  /\b(invoice|receipt|order)(?:[ \t]+(?:number|no\.?|id))?[ \t]*[#:]?[ \t]*#?(?=[A-Za-z0-9-]{0,40}\d)[A-Za-z0-9-]{4,40}/gi;
const CURRENCY_RE =
  /[$€£¥][ \t]?\d[\d,]{0,15}(?:\.\d{1,4})?|\b(?:USD|EUR|GBP|CAD|AUD)[ \t]?\d[\d,]{0,15}(?:\.\d{1,4})?|\b\d[\d,]{0,15}(?:\.\d{1,4})?[ \t]?(?:USD|EUR|GBP|CAD|AUD|usd|eur|gbp|dollars?|bucks|euros?)\b/g;
const PHONE_RE =
  /(?<![\w.])(?:\+\d{1,3}[ .-]?)?(?:\(\d{1,4}\)[ .-]?)?\d{2,4}[ .-]\d{3,4}[ .-]\d{3,5}(?![\w.])|(?<![\w.])\+\d{8,15}(?![\w.])|(?<![\w(])\(\d{3}\)[ \t]?\d{3}[ .-]\d{4}(?![\w.])/g;

const SCRUB_DIGIT_RE = /\d/g;
const IBAN_HEAD_RE = /[A-Z]{2}\d{2}/;
const INVOICE_KEYWORD_RE = /invoice|receipt|order/i;
const CURRENCY_SYMBOL_RE = /[$€£¥]/;
const CURRENCY_KEYWORD_RE = /usd|eur|gbp|cad|aud|dollar|bucks/i;

interface ScrubSignals {
  /** ASCII digit count, capped at the card minimum because every gate is at or below it. */
  digits: number;
  hasIbanHead: boolean;
  hasCurrencySymbol: boolean;
  hasInvoiceKeyword: boolean;
  hasCurrencyKeyword: boolean;
}

/** Single early-exiting pass collecting the cheap necessary conditions for the scrub passes. */
function scanScrubSignals(text: string): ScrubSignals {
  let digits = 0;
  const digitRe = SCRUB_DIGIT_RE;
  digitRe.lastIndex = 0;
  while (digits < CARD_MIN_DIGITS) {
    if (digitRe.exec(text) === null) break;
    digits += 1;
  }
  const hasDigits = digits >= 1;
  return {
    digits,
    hasIbanHead: digits >= 2 && IBAN_HEAD_RE.test(text),
    hasCurrencySymbol: hasDigits && CURRENCY_SYMBOL_RE.test(text),
    hasInvoiceKeyword: hasDigits && INVOICE_KEYWORD_RE.test(text),
    hasCurrencyKeyword: hasDigits && CURRENCY_KEYWORD_RE.test(text),
  };
}

/**
 * Scrubs credentials, third-party provider keys, secrets, emails, IPs, Pylon URLs, IBANs,
 * Luhn-valid card numbers, UUIDs, Kilo session IDs, Stripe IDs, receipt and invoice references,
 * currency amounts, and phone numbers from plain text. Cards and IBANs run before phones so a
 * spaced card number is never half-matched as a phone.
 */
export function scrubPylonText(text: string): string {
  let out = projectText(redactPylonUrls(text)).replace(PROVIDER_KEY_RE, '[secret]');
  if (out.indexOf('-') !== -1) out = out.replace(UUID_RE, '[uuid]');
  const signals = scanScrubSignals(out);
  if (signals.hasIbanHead) out = out.replace(IBAN_RE, '[iban]');
  if (signals.digits >= CARD_MIN_DIGITS) out = redactCards(out);
  if (out.indexOf('ses_') !== -1) out = out.replace(KILO_SESSION_RE, '[session]');
  if (out.indexOf('_') !== -1) out = out.replace(STRIPE_ID_RE, '[stripe-id]');
  if (out.indexOf('#') !== -1) out = out.replace(RECEIPT_ID_RE, '[receipt-id]');
  if (signals.hasInvoiceKeyword) {
    out = out.replace(INVOICE_REF_RE, '$1 [invoice-id]');
  }
  if (signals.hasCurrencySymbol || signals.hasCurrencyKeyword) {
    out = out.replace(CURRENCY_RE, '[amount]');
  }
  if (signals.digits >= 8) out = out.replace(PHONE_RE, '[phone]');
  return out;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  // Never leave a lone high surrogate at the cut.
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

const PYLON_SCRUB_TAIL_NUMERIC_RE = /^[+\-().,#/$€£¥]*\d[\d+\-().,#/$€£¥]*$/;
const PYLON_SCRUB_TAIL_NUMERIC_CHAR_RE = /^[+\-().,#/$€£¥\d]$/;
const PYLON_SCRUB_TAIL_ALNUM_CHAR_RE = /^[A-Z0-9]$/;
// A valid IBAN has at most 34 alphanumerics, so backward trimming of unlabeled uppercase
// continuation groups stops once that span is exceeded and ordinary tokens are never erased
// wholesale. Numeric runs are intentionally uncapped: partially trimming a card/phone/currency
// run can leave a fragment below the scrubber's detection threshold.
const PYLON_SCRUB_TAIL_IBAN_CHARS_MAX = 34;
const PYLON_SCRUB_TAIL_IBAN_GROUP_MAX = 4;

/** Drops the trailing token that was cut mid-token by the conversion cap. */
function dropTrailingPartialToken(text: string): string {
  let index = text.length - 1;
  while (index >= 0 && !isTokenSeparator(text[index])) index -= 1;
  return index < 0 ? '' : text.slice(0, index).trimEnd();
}

interface ScrubTailSuffix {
  start: number;
  ibanChars?: number;
}

/** Start of a trailing numeric scrub-token suffix, regardless of any label prefix. */
function trailingNumericSuffix(token: string): ScrubTailSuffix | null {
  let start = token.length;
  while (start > 0 && PYLON_SCRUB_TAIL_NUMERIC_CHAR_RE.test(token[start - 1])) start -= 1;
  if (start === token.length || !PYLON_SCRUB_TAIL_NUMERIC_RE.test(token.slice(start))) return null;
  return { start };
}

/**
 * Uppercase alphanumerics in a trailing IBAN suffix, regardless of any label or punctuation
 * prefix. A short trailing group (`3704`, `IBAN:DE89`) is a continuation group; a longer token
 * is only a plausible IBAN head when a `[A-Z]{2}\d{2}...` suffix of at most 34 characters ends
 * the token. Ordinary uppercase words (`ERROR`) have no digits and are kept.
 */
function trailingIbanSuffix(token: string): ScrubTailSuffix | null {
  let runStart = token.length;
  while (runStart > 0 && PYLON_SCRUB_TAIL_ALNUM_CHAR_RE.test(token[runStart - 1])) runStart -= 1;
  const runLength = token.length - runStart;
  if (runLength === 0) return null;
  if (runLength <= PYLON_SCRUB_TAIL_IBAN_GROUP_MAX) {
    return { start: runStart, ibanChars: runLength };
  }
  const earliest = Math.max(runStart, token.length - PYLON_SCRUB_TAIL_IBAN_CHARS_MAX);
  for (let start = earliest; start <= token.length - 4; start += 1) {
    const first = token.charCodeAt(start);
    const second = token.charCodeAt(start + 1);
    if (
      first >= 65 &&
      first <= 90 &&
      second >= 65 &&
      second <= 90 &&
      isAsciiDigit(token[start + 2]) &&
      isAsciiDigit(token[start + 3])
    ) {
      return { start, ibanChars: token.length - start };
    }
  }
  return null;
}

/**
 * Drops trailing tokens that could still be part of a longer spaced scrub token (card, IBAN,
 * phone, currency) if more source followed. Patterns only span single spaces, so a double
 * space, newline, tab, or non-token character ends the scan.
 */
function trimIncompleteScrubTail(text: string): string {
  let end = text.length;
  let ibanChars = 0;
  while (end > 0) {
    let start = end;
    while (start > 0 && !isTokenSeparator(text[start - 1])) start -= 1;
    const token = text.slice(start, end);
    const numericSuffix = trailingNumericSuffix(token);
    const ibanSuffix = trailingIbanSuffix(token);
    // A labeled numeric token or a plausible IBAN head cannot continue a scrub token to the
    // left, so drop it with the tail and stop instead of erasing ordinary tokens before it.
    const ibanHead =
      ibanSuffix !== null &&
      (ibanSuffix.start > 0 || (ibanSuffix.ibanChars ?? 0) > PYLON_SCRUB_TAIL_IBAN_GROUP_MAX);
    if ((numericSuffix !== null && numericSuffix.start > 0) || ibanHead) {
      return start === 0 ? '' : text.slice(0, start - 1).trimEnd();
    }
    if (numericSuffix === null) {
      if (ibanSuffix === null) return text.slice(0, end).trimEnd();
      const tokenIbanChars = ibanSuffix.ibanChars ?? 0;
      if (ibanChars + tokenIbanChars > PYLON_SCRUB_TAIL_IBAN_CHARS_MAX) {
        return text.slice(0, end).trimEnd();
      }
      ibanChars += tokenIbanChars;
    }
    // Pure numeric tokens are part of a card/phone/currency run and are always trimmed whole
    // so the run is never cut short and left below the scrubber's detection threshold.
    if (start === 0) return '';
    const separator = text[start - 1];
    if (separator !== ' ' || (start >= 2 && text[start - 2] === ' ')) {
      return text.slice(0, start - 1).trimEnd();
    }
    end = start - 1;
  }
  return '';
}

export interface PylonHtmlProjectionWork {
  /**
   * Total HTML source characters consumed by conversion across widening passes, including
   * fallback re-scans after a nested raw block.
   */
  scannedHtmlChars: number;
  /** Length of the plain text handed to the scrubber on the final pass. */
  scrubbedChars: number;
}

/** HTML-stripped, scrubbed, and capped free text. */
export function projectPylonHtml(
  html: string,
  max: number,
  onWork?: (work: PylonHtmlProjectionWork) => void
): string {
  // Conversion stops once the plain-text budget is reached, so ordinary long inputs stay bounded
  // near `max`; leading markup, CSS, comments, and format characters are skipped without counting
  // toward that budget, so they never hide visible content that follows them. Widening reuses
  // the converter's scan position and sink, so widening does not rescan a hidden prefix except
  // for the one-time nested raw-block fallback, which `PylonHtmlProjectionWork.scannedHtmlChars`
  // accounts for.
  const converter = new HtmlConverter(html);
  let budget = Math.min(RAW_TEXT_MAX_CHARS, Math.max(1, max + PYLON_BOUNDARY_MARGIN));
  let scannedHtmlChars = 0;
  for (;;) {
    const conversion = converter.run(budget);
    scannedHtmlChars += conversion.scannedChars;
    if (!conversion.stoppedEarly) {
      const scrubbed = scrubPylonText(conversion.text);
      onWork?.({ scannedHtmlChars, scrubbedChars: conversion.text.length });
      return truncate(scrubbed, max);
    }
    if (budget >= RAW_TEXT_MAX_CHARS) {
      // At the cap we cannot widen further. Exclude any token the cap severed and any trailing
      // token that could continue across spaces, then scrub only the safe prefix.
      let scrubInput = conversion.text;
      if (conversion.tokenTruncated) scrubInput = dropTrailingPartialToken(scrubInput);
      scrubInput = trimIncompleteScrubTail(scrubInput);
      const scrubbed = scrubPylonText(scrubInput);
      onWork?.({ scannedHtmlChars, scrubbedChars: scrubInput.length });
      return truncate(scrubbed, max);
    }
    if (conversion.tokenTruncated) {
      // The scrubbed result would be discarded before widening, so skip the wasted pass.
      budget = Math.min(RAW_TEXT_MAX_CHARS, budget * 2);
      continue;
    }
    const scrubbed = scrubPylonText(conversion.text);
    if (scrubbed.length >= max + PYLON_TAIL_GUARD) {
      onWork?.({ scannedHtmlChars, scrubbedChars: conversion.text.length });
      return truncate(scrubbed, max);
    }
    // Heavy redaction shrank the plain text well below the scrub budget; widen by the observed
    // raw-to-scrubbed ratio so filling the projection takes fewer full-prefix re-scrubs.
    const shrinkage =
      scrubbed.length === 0 ? 2 : Math.ceil(budget * (conversion.text.length / scrubbed.length));
    budget = Math.min(RAW_TEXT_MAX_CHARS, Math.max(budget * 2, shrinkage));
  }
}

/**
 * A short metadata value (state, source, tag, custom field): entities decoded and format
 * characters removed before scrubbing, so they cannot hide an email or key; single line, capped.
 */
function projectMeta(value: string, max: number): string {
  const plain = decodeEntities(capRaw(value, 4 * max))
    .replace(FORMAT_CHAR_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return truncate(scrubPylonText(plain), max);
}

const OptionalText = z.string().nullish();
// Structural identifiers and timestamps are forwarded verbatim (the scanner needs the real
// issue ID to read its messages), so their shape is pinned instead of scrubbed.
const PylonIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const TimestampSchema = z.string().regex(/^[0-9][0-9T:.+ Z-]{0,63}$/);

/**
 * The raw Pylon issue fields the projection reads. `z.object` strips every other key, and the
 * projection below builds its output field by field, so dropped fields can never pass through.
 */
const RawIssueSchema = z.object({
  id: PylonIdSchema,
  number: z.number().int().nonnegative(),
  created_at: TimestampSchema,
  updated_at: TimestampSchema.nullish(),
  latest_message_time: TimestampSchema.nullish(),
  state: OptionalText,
  source: OptionalText,
  type: OptionalText,
  title: OptionalText,
  body_html: OptionalText,
  tags: z.array(z.unknown()).nullish(),
  custom_fields: z.record(z.string(), z.unknown()).nullish(),
  number_of_touches: z.number().int().nonnegative().nullish(),
});

const RawCustomFieldSchema = z.object({
  value: z.unknown().optional(),
  values: z.array(z.unknown()).nullish(),
});

function customFieldText(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw;
  const parsed = RawCustomFieldSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  if (typeof parsed.data.value === 'string' && parsed.data.value !== '') return parsed.data.value;
  if (typeof parsed.data.value === 'number' || typeof parsed.data.value === 'boolean') {
    return String(parsed.data.value);
  }
  const values = (parsed.data.values ?? []).filter(v => typeof v === 'string');
  return values.length === 0 ? undefined : values.join(', ');
}

function projectCustomFields(
  raw: Record<string, unknown> | null | undefined
): PylonIssueProjection['customFields'] {
  const out: PylonIssueProjection['customFields'] = {};
  if (raw === null || raw === undefined) return out;
  for (const key of PYLON_ALLOWED_CUSTOM_FIELD_KEYS) {
    if (!Object.hasOwn(raw, key)) continue;
    const text = customFieldText(raw[key]);
    if (text !== undefined) out[key] = projectMeta(text, CUSTOM_FIELD_MAX_CHARS);
  }
  return out;
}

/** Projects one raw Pylon issue; `null` when it lacks the required identity fields. */
export function projectPylonIssue(raw: unknown): PylonIssueProjection | null {
  const parsed = RawIssueSchema.safeParse(raw);
  if (!parsed.success) return null;
  const issue = parsed.data;
  const tags: string[] = [];
  for (const tag of issue.tags ?? []) {
    if (tags.length >= MAX_TAGS) break;
    if (typeof tag === 'string' && tag !== '') tags.push(projectMeta(tag, TAG_MAX_CHARS));
  }
  return {
    id: issue.id,
    number: issue.number,
    createdAt: issue.created_at,
    updatedAt: issue.updated_at ?? issue.created_at,
    latestMessageTime: issue.latest_message_time ?? null,
    state: projectMeta(issue.state ?? 'unknown', META_MAX_CHARS),
    source: projectMeta(issue.source ?? 'unknown', META_MAX_CHARS),
    type: projectMeta(issue.type ?? 'unknown', META_MAX_CHARS),
    tags,
    customFields: projectCustomFields(issue.custom_fields),
    numberOfTouches: issue.number_of_touches ?? 0,
    title: projectPylonHtml(issue.title ?? '', PYLON_TITLE_MAX_CHARS),
    bodyText: projectPylonHtml(issue.body_html ?? '', PYLON_BODY_MAX_CHARS),
  };
}

const RawMessageSchema = z.object({
  id: PylonIdSchema,
  timestamp: TimestampSchema,
  is_private: z.boolean().nullish(),
  message_html: OptionalText,
  author: z
    .object({
      name: OptionalText,
      contact: z.unknown().optional(),
      user: z.unknown().optional(),
    })
    .nullish(),
  file_urls: z.unknown().optional(),
});

export function pylonAuthorRole(
  author: z.infer<typeof RawMessageSchema>['author']
): PylonAuthorRole {
  if (author === null || author === undefined) return 'unknown';
  if (author.contact !== null && author.contact !== undefined) return 'customer';
  if (author.user !== null && author.user !== undefined) return 'agent';
  if (typeof author.name === 'string' && /bot\b|^supportbot$/i.test(author.name.trim())) {
    return 'bot';
  }
  return 'unknown';
}

/** Projects one raw Pylon message; `null` when it lacks the required identity fields. */
export function projectPylonMessage(raw: unknown): PylonMessageProjection | null {
  const parsed = RawMessageSchema.safeParse(raw);
  if (!parsed.success) return null;
  const message = parsed.data;
  return {
    id: message.id,
    timestamp: message.timestamp,
    isPrivate: message.is_private === true,
    authorRole: pylonAuthorRole(message.author),
    hasAttachments: Array.isArray(message.file_urls) && message.file_urls.length > 0,
    text: projectPylonHtml(message.message_html ?? '', PYLON_MESSAGE_MAX_CHARS),
  };
}

/** Projects raw elements up to `limit`; a malformed element fails the whole page closed. */
function projectAll<T>(raw: unknown, limit: number, project: (value: unknown) => T | null) {
  if (!Array.isArray(raw)) return null;
  const out: T[] = [];
  for (const element of raw) {
    if (out.length >= limit) break;
    const projected = project(element);
    if (projected === null) return null;
    out.push(projected);
  }
  return out;
}

export function projectPylonIssues(raw: unknown, limit: number): PylonIssueProjection[] | null {
  return projectAll(raw, limit, projectPylonIssue);
}

export function projectPylonMessages(raw: unknown, limit: number): PylonMessageProjection[] | null {
  return projectAll(raw, limit, projectPylonMessage);
}
