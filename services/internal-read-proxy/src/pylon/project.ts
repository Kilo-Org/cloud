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

/** Raw free text is capped before any scan; projections keep at most 4,000 chars of it. */
const RAW_TEXT_MAX_CHARS = 64 * 1024;
/**
 * Extra plain text kept past a projection cap before scrubbing so a sensitive token straddling
 * the cut is still matched whole, then truncated after redaction.
 */
const SCRUB_BOUNDARY_MARGIN = 512;
/** Extra prefix scanned so a truncated entity/tag at the buffer edge cannot shorten the output. */
const PREFIX_SAFETY_CHARS = 32;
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

/** ASCII case-insensitive prefix check without allocating a lowercased copy of `source`. */
function startsWithAsciiInsensitive(source: string, index: number, needle: string): boolean {
  if (index + needle.length > source.length) return false;
  for (let i = 0; i < needle.length; i += 1) {
    let code = source.charCodeAt(index + i);
    if (code >= 65 && code <= 90) code += 32;
    if (code !== needle.charCodeAt(i)) return false;
  }
  return true;
}

function blockTagAt(source: string, index: number): 'script' | 'style' | null {
  if (startsWithAsciiInsensitive(source, index, '<script')) return 'script';
  if (startsWithAsciiInsensitive(source, index, '<style')) return 'style';
  return null;
}

/** Index just past the closing `>` of a script/style block opened at `start`, or -1. */
function findBlockEnd(source: string, start: number, tag: 'script' | 'style'): number {
  const closeTag = tag === 'script' ? '</script' : '</style';
  let index = source.indexOf('<', start);
  while (index !== -1) {
    if (startsWithAsciiInsensitive(source, index, closeTag)) {
      const closeEnd = source.indexOf('>', index);
      return closeEnd === -1 ? -1 : closeEnd + 1;
    }
    index = source.indexOf('<', index + 1);
  }
  return -1;
}

/**
 * Removes `<script>`/`<style>` blocks whole (an unclosed block drops the rest of the text) using
 * inline ASCII case-insensitive comparisons so no lowercased copy of `html` is allocated.
 */
function stripRawTextBlocks(html: string): string {
  const chunks: string[] = [];
  let copiedUntil = 0;
  for (;;) {
    let index = html.indexOf('<', copiedUntil);
    let tag: 'script' | 'style' | null = null;
    while (index !== -1) {
      tag = blockTagAt(html, index);
      if (tag !== null) break;
      index = html.indexOf('<', index + 1);
    }
    if (tag === null) break;
    chunks.push(html.slice(copiedUntil, index));
    const closeEnd = findBlockEnd(html, index, tag);
    if (closeEnd === -1) {
      copiedUntil = html.length;
      break;
    }
    copiedUntil = closeEnd;
  }
  if (chunks.length === 0) return html;
  chunks.push(html.slice(copiedUntil));
  return chunks.join(' ');
}

/**
 * Prefix of `stripRawTextBlocks(html)` of at most `maxLen` chars, stopping before scanning past
 * the visible prefix. `complete` is false when more input could contribute to the prefix.
 */
function stripRawTextBlocksPrefix(
  html: string,
  maxLen: number
): { text: string; complete: boolean } {
  let out = '';
  let visibleStart = 0;
  let searchPos = 0;
  while (searchPos < html.length) {
    if (out.length >= maxLen) return { text: out, complete: false };
    const open = html.indexOf('<', searchPos);
    if (open === -1) {
      const remaining = maxLen - out.length;
      const rest = html.length - visibleStart;
      if (rest <= remaining) {
        out += html.slice(visibleStart);
        return { text: out, complete: true };
      }
      out += html.slice(visibleStart, visibleStart + remaining);
      return { text: out, complete: false };
    }
    const remaining = maxLen - out.length;
    if (open - visibleStart >= remaining) {
      out += html.slice(visibleStart, visibleStart + remaining);
      return { text: out, complete: false };
    }
    const tag = blockTagAt(html, open);
    if (tag === null) {
      searchPos = open + 1;
      continue;
    }
    const visibleEnd = open;
    const visibleLen = visibleEnd - visibleStart;
    if (visibleLen > 0) {
      const remaining = maxLen - out.length;
      if (visibleLen >= remaining) {
        out += html.slice(visibleStart, visibleStart + remaining);
        return { text: out, complete: false };
      }
      out += html.slice(visibleStart, visibleEnd);
    }
    const closeEnd = findBlockEnd(html, open, tag);
    if (closeEnd === -1) {
      if (out.length < maxLen) out += ' ';
      return { text: out, complete: true };
    }
    visibleStart = closeEnd;
    searchPos = closeEnd;
    if (out.length < maxLen) out += ' ';
  }
  if (visibleStart < html.length) {
    const remaining = maxLen - out.length;
    if (remaining > 0) {
      const rest = html.length - visibleStart;
      if (rest <= remaining) {
        out += html.slice(visibleStart);
        return { text: out, complete: true };
      }
      out += html.slice(visibleStart, visibleStart + remaining);
      return { text: out, complete: false };
    }
    return { text: out, complete: false };
  }
  return { text: out, complete: true };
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
function tagEnd(source: string, open: number): number {
  const first = source[open + 1];
  const isEndTag = first === '/';
  if (first === '!' || first === '?' || (isEndTag && !isAsciiLetter(source[open + 2]))) {
    const close = source.indexOf('>', open + 2);
    return close === -1 ? -1 : close + 1;
  }
  let state = TAG_NAME;
  let i = isEndTag ? open + 2 : open + 1;
  while (i < source.length) {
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

/**
 * Pure HTML to plain text: drops comments and every tag, turns block tags into newlines and
 * cells into spaces, decodes the common named and numeric entities, removes format characters,
 * and collapses whitespace. Every character is visited a bounded number of times: an unclosed
 * comment or tag ends the scan instead of rescanning.
 */
function parseHtmlToText(source: string): string {
  let out = '';
  let cursor = 0;
  while (cursor < source.length) {
    const open = source.indexOf('<', cursor);
    if (open === -1) {
      out += source.slice(cursor);
      break;
    }
    out += source.slice(cursor, open);
    if (source.startsWith('<!--', open)) {
      const commentEnd = source.indexOf('-->', open + 4);
      // An unclosed comment hides the rest of the text, as it does in a browser.
      if (commentEnd === -1) break;
      cursor = commentEnd + 3;
      continue;
    }
    // Only `<` followed by a tag-name start opens a tag; `a < b` keeps its literal `<`.
    if (!/[A-Za-z/!?]/.test(source[open + 1] ?? '')) {
      out += '<';
      cursor = open + 1;
      continue;
    }
    const close = tagEnd(source, open);
    if (close === -1) {
      // An unclosed tag (including an unclosed quoted attribute) is discarded with the rest of
      // the input, matching HTML5 EOF tag handling so raw markup and attributes cannot leak.
      break;
    }
    const closing = source[open + 1] === '/';
    const nameStart = closing ? open + 2 : open + 1;
    let nameEnd = nameStart;
    while (nameEnd < close && /[A-Za-z0-9]/.test(source[nameEnd])) nameEnd += 1;
    const name = source.slice(nameStart, nameEnd).toLowerCase();
    // Inline tags (`<b>`, `<a>`, `<span>`) vanish so `<b>x</b>,` stays `x,`.
    if (name === 'br' || name === 'hr') out += '\n';
    else if (Object.hasOwn(BLOCK_TAGS, name)) out += closing ? '\n' : ' ';
    else if (Object.hasOwn(CELL_TAGS, name)) out += ' ';
    cursor = close;
  }
  return decodeEntities(out)
    .replace(FORMAT_CHAR_RE, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function htmlToText(html: string): string {
  return parseHtmlToText(stripRawTextBlocks(html));
}

const PYLON_HOST_RE = /usepylon\.com/gi;

/**
 * Every `usepylon.com` URL or host reference (app, portal, attachment links) whole. Matches run
 * case-insensitively on `text` itself, so every index slices the same string it came from.
 */
function redactPylonUrls(text: string): string {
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

// Third-party provider credentials customers paste while debugging BYOK setups (Google, Groq,
// xAI, Hugging Face, AWS, Stripe secret/restricted, Slack, GitLab, GitHub OAuth/app tokens).
// Prefix-anchored with bounded bodies, so each position costs O(1).
const PROVIDER_KEY_RE =
  /(?<![A-Za-z0-9])(?:AIza[0-9A-Za-z_-]{35}|gsk_[A-Za-z0-9]{20,128}|xai-[A-Za-z0-9]{20,128}|hf_[A-Za-z0-9]{20,128}|(?:AKIA|ASIA)[A-Z0-9]{16}|[sr]k_(?:live|test)_[A-Za-z0-9]{10,128}|xox[abprs]-[A-Za-z0-9-]{10,128}|glpat-[A-Za-z0-9_-]{20,128}|gh[ousr]_[A-Za-z0-9]{20,128})/g;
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

/**
 * Scrubs credentials, third-party provider keys, secrets, emails, IPs, Pylon URLs, IBANs,
 * Luhn-valid card numbers, UUIDs, Kilo session IDs, Stripe IDs, receipt and invoice references,
 * currency amounts, and phone numbers from plain text. Cards and IBANs run before phones so a
 * spaced card number is never half-matched as a phone.
 */
export function scrubPylonText(text: string): string {
  let out = projectText(redactPylonUrls(text)).replace(PROVIDER_KEY_RE, '[secret]');
  if (out.indexOf('-') !== -1) out = out.replace(UUID_RE, '[uuid]');
  out = out.replace(IBAN_RE, '[iban]');
  out = redactCards(out);
  if (out.indexOf('ses_') !== -1) out = out.replace(KILO_SESSION_RE, '[session]');
  if (out.indexOf('_') !== -1) out = out.replace(STRIPE_ID_RE, '[stripe-id]');
  if (out.indexOf('#') !== -1) out = out.replace(RECEIPT_ID_RE, '[receipt-id]');
  out = out.replace(INVOICE_REF_RE, '$1 [invoice-id]');
  out = out.replace(CURRENCY_RE, '[amount]');
  return out.replace(PHONE_RE, '[phone]');
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  // Never leave a lone high surrogate at the cut.
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

/** HTML-stripped, scrubbed, and capped free text. */
export function projectPylonHtml(html: string, max: number): string {
  if (max <= 0) return '';
  const raw = capRaw(html, RAW_TEXT_MAX_CHARS);
  if (raw.length === 0) return '';
  const need = Math.min(RAW_TEXT_MAX_CHARS, max + SCRUB_BOUNDARY_MARGIN);
  let prefixLen = Math.min(raw.length, Math.max(need + PREFIX_SAFETY_CHARS, PREFIX_SAFETY_CHARS));
  let plain = '';
  for (;;) {
    const { text: stripped, complete } = stripRawTextBlocksPrefix(raw, prefixLen);
    plain = parseHtmlToText(stripped);
    if (complete || plain.length >= need + PREFIX_SAFETY_CHARS) break;
    if (prefixLen >= raw.length) break;
    prefixLen = Math.min(raw.length, Math.max(prefixLen + 1, prefixLen * 2));
  }
  let bounded = plain.length > need ? plain.slice(0, need) : plain;
  if (plain.length > need && need > 0) {
    const code = bounded.charCodeAt(need - 1);
    if (code >= 0xd800 && code <= 0xdbff) bounded = bounded.slice(0, -1);
  }
  return truncate(scrubPylonText(bounded), max);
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
