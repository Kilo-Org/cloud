import type { CaptureResult, Properties } from 'posthog-js';
import {
  SENSITIVE_PATHS,
  SENSITIVE_QUERY_PARAMS,
  sanitizeAnalyticsPathname,
  sanitizeAnalyticsText,
  sanitizeAnalyticsUrl,
  sanitizeAnalyticsUrlValue,
} from '@kilocode/web-shared/lib/sanitize-analytics-url';

const URL_PROPERTY_KEYS = new Set([
  '$current_url',
  '$referrer',
  '$referring_domain',
  '$initial_current_url',
  '$initial_referrer',
  '$initial_referring_domain',
  '$session_entry_url',
  '$session_entry_referrer',
  '$session_entry_referring_domain',
  '$external_click_url',
]);

const PATH_PROPERTY_KEYS = new Set([
  '$pathname',
  '$initial_pathname',
  '$session_entry_pathname',
  '$prev_pageview_pathname',
]);

const TEXT_PROPERTY_KEYS = new Set(['$elements_chain', '$el_text']);

const BARE_ELEMENT_URL_ATTRIBUTE_KEYS = new Set(['href', 'src', 'action']);

const INITIAL_PERSON_INFO_URL_KEYS = new Set(['r', 'u']);

const IDENTITY_PROPERTY_KEYS = new Set(['email', '$email', 'name', '$name']);

const EMAIL_REDACTION = '[redacted-email]';

const URL_STOP_CHAR = /[\s"'<>`]/;
const URL_WHITESPACE_CHAR = /[ \t\r\n]/;
const URL_CONTROL_WHITESPACE_CHAR = /[\t\n\r]/;
const RELATIVE_URL_BOUNDARY = /[\s"'`<>()[\]{},;:|\\=^]/;
const RELATIVE_PATH_CHAR = /[^\s"'`<>()[\]{},;|\\/?#:]/;
const EMBEDDED_URL_DELIMITERS = new Set([',', ';', '|', '\\', '^', ':']);
const PATH_RELATIVE_URL_PATTERN =
  /^(?:[^\s"'<>`()[\]{},;|\\/?#:]+(?:\/[^\s"'<>`()[\]{},;|\\/?#:]*)*)?(?:[?#]|$)/;
const TRAILING_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?', '|', '\\', '^']);
const TRAILING_CLOSERS = new Map([
  [')', '('],
  [']', '['],
  ['}', '{'],
]);
const NESTED_PATH_QUERY_PARAM = 'callbackpath';
const MAX_NESTED_PATH_DEPTH = 4;
const MAX_EMBEDDED_URL_DEPTH = 6;

function isRecord(value: unknown): value is Properties {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSensitivePath(path: string): boolean {
  try {
    const pathname = new URL(path, 'https://example.test').pathname;
    try {
      return SENSITIVE_PATHS.has(decodeURIComponent(pathname));
    } catch {
      return SENSITIVE_PATHS.has(pathname);
    }
  } catch {
    return false;
  }
}

function resolvePathnameForCapabilityMatch(path: string): string {
  let pathname = path;
  try {
    pathname = new URL(path, 'https://example.test').pathname;
  } catch {
    pathname = path;
  }
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // Keep the encoded pathname when it contains malformed escapes.
  }
  return pathname.startsWith('/') ? pathname : `/${pathname}`;
}

function hasCapabilityPathname(pathname: string): boolean {
  const resolved = resolvePathnameForCapabilityMatch(pathname);
  return sanitizeAnalyticsText(resolved) !== resolved;
}

function sanitizeRootPathname(pathname: string): string {
  const resolved = resolvePathnameForCapabilityMatch(pathname);
  const redacted = sanitizeAnalyticsText(resolved);
  return redacted !== resolved ? redacted : sanitizeAnalyticsText(pathname);
}

function sanitizeRelativePath(path: string): string {
  const resolved = resolvePathnameForCapabilityMatch(path);
  const redacted = sanitizeAnalyticsText(resolved);
  if (redacted !== resolved) {
    return path.startsWith('/') ? redacted : redacted.replace(/^\/+/, '');
  }
  return sanitizeAnalyticsText(path);
}

function stripUrlControlWhitespace(value: string): string {
  return value.replace(/[\t\n\r]/g, '');
}

function hasSensitiveFragment(fragment: string): boolean {
  if (!fragment.includes('=')) return false;
  for (const [key] of new URLSearchParams(fragment)) {
    if (SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) return true;
  }
  return false;
}

function hasSensitiveNestedPath(value: string, depth: number): boolean {
  if (depth >= MAX_NESTED_PATH_DEPTH) return true;
  if (sanitizeAnalyticsText(value) !== value) return true;
  const fragmentStart = value.indexOf('#');
  const beforeFragment = fragmentStart === -1 ? value : value.slice(0, fragmentStart);
  const fragment = fragmentStart === -1 ? '' : value.slice(fragmentStart + 1);
  const queryStart = beforeFragment.indexOf('?');
  const path = queryStart === -1 ? beforeFragment : beforeFragment.slice(0, queryStart);
  const query = queryStart === -1 ? '' : beforeFragment.slice(queryStart + 1);

  if (isSensitivePath(path)) return true;
  if (query && hasSensitiveQuery(query, depth + 1)) return true;
  return fragment !== '' && hasSensitiveFragment(fragment);
}

function hasSensitiveQuery(searchParams: string, depth: number): boolean {
  for (const [key, value] of new URLSearchParams(searchParams)) {
    const name = key.toLowerCase();
    if (SENSITIVE_QUERY_PARAMS.has(name)) return true;
    if (name === NESTED_PATH_QUERY_PARAM && hasSensitiveNestedPath(value, depth)) return true;
  }
  return false;
}

function hasSensitiveUrlData(value: string): boolean {
  try {
    const url = new URL(value, 'https://example.test');
    if (sanitizeAnalyticsText(url.pathname) !== url.pathname) return true;
    if (hasCapabilityPathname(url.pathname)) return true;
    if (isSensitivePath(url.pathname)) return true;
    if (url.search && hasSensitiveQuery(url.search.slice(1), 0)) return true;
    const fragment = url.hash.slice(1);
    return fragment !== '' && hasSensitiveFragment(fragment);
  } catch {
    return false;
  }
}

function hasUnmatchedCloser(value: string, closer: string, opener: string): boolean {
  let balance = 0;
  for (const char of value) {
    if (char === opener) balance++;
    else if (char === closer) balance--;
  }
  return balance < 0;
}

function splitTrailingPunctuation(value: string): [string, string] {
  let end = value.length;
  while (end > 0) {
    const char = value.charAt(end - 1);
    const opener = TRAILING_CLOSERS.get(char);
    if (
      TRAILING_PUNCTUATION.has(char) ||
      (opener && hasUnmatchedCloser(value.slice(0, end), char, opener))
    ) {
      end--;
      continue;
    }
    break;
  }
  return [value.slice(0, end), value.slice(end)];
}

function sanitizeEmbeddedUrl(value: string): string {
  if (!hasSensitiveUrlData(value)) return value;

  const isProtocolRelative = value.startsWith('//');
  try {
    const url = new URL(value, 'https://example.test');
    const origin = isProtocolRelative
      ? `//${url.host}`
      : value.startsWith('/')
        ? ''
        : `${url.protocol}//${url.host}`;
    return sanitizeAnalyticsUrl(
      origin,
      sanitizeRootPathname(url.pathname),
      url.searchParams.toString(),
      url.hash.slice(1)
    );
  } catch {
    return value;
  }
}

function sanitizeRelativeUrl(value: string): string {
  const originalValue = value;
  const normalizedValue = stripUrlControlWhitespace(value);

  if (normalizedValue.startsWith('?')) {
    const fragmentStart = normalizedValue.indexOf('#');
    const searchParams =
      fragmentStart === -1 ? normalizedValue.slice(1) : normalizedValue.slice(1, fragmentStart);
    const fragment = fragmentStart === -1 ? '' : normalizedValue.slice(fragmentStart + 1);
    if (!hasSensitiveQuery(searchParams, 0) && !hasSensitiveFragment(fragment)) {
      return originalValue;
    }
    return sanitizeAnalyticsUrl('', '', searchParams, fragment);
  }

  if (normalizedValue.startsWith('#')) {
    const fragment = normalizedValue.slice(1);
    if (!hasSensitiveFragment(fragment)) return originalValue;
    return sanitizeAnalyticsUrl('', '', '', fragment);
  }

  const fragmentStart = normalizedValue.indexOf('#');
  const beforeFragment =
    fragmentStart === -1 ? normalizedValue : normalizedValue.slice(0, fragmentStart);
  const fragment = fragmentStart === -1 ? '' : normalizedValue.slice(fragmentStart + 1);
  const queryStart = beforeFragment.indexOf('?');
  const path = queryStart === -1 ? beforeFragment : beforeFragment.slice(0, queryStart);
  const searchParams = queryStart === -1 ? '' : beforeFragment.slice(queryStart + 1);
  const sanitizedPath = sanitizeRelativePath(path);
  const isSensitive = isSensitivePath(path);
  if (
    sanitizedPath === path &&
    !isSensitive &&
    !hasSensitiveQuery(searchParams, 0) &&
    !hasSensitiveFragment(fragment)
  ) {
    return originalValue;
  }
  return sanitizeAnalyticsUrl('', sanitizedPath, searchParams, fragment);
}

type EmbeddedUrlKind = 'absolute' | 'root' | 'relative';

interface EmbeddedUrlScanContext {
  nextStop: Int32Array;
  nextMarker: Int32Array;
  relativeEnd: Int32Array;
}

function isLetter(char: string | undefined): boolean {
  return char !== undefined && /[a-z]/i.test(char);
}

function isSchemeChar(char: string | undefined): boolean {
  return char !== undefined && /[a-z0-9+.-]/i.test(char);
}

function isRootRelativeStart(value: string, index: number): boolean {
  if (value[index] !== '/') return false;
  if (index === 0) return true;
  return !/[a-z0-9]/i.test(value[index - 1]);
}

function createEmbeddedUrlScanContext(value: string): EmbeddedUrlScanContext {
  const length = value.length;
  const nextStop = new Int32Array(length + 1);
  const nextMarker = new Int32Array(length + 1);
  const relativeEnd = new Int32Array(length + 1);
  nextStop[length] = length;
  nextMarker[length] = length;
  relativeEnd[length] = length;
  let runEnd = length;

  for (let index = length - 1; index >= 0; index--) {
    const char = value[index];
    nextStop[index] = URL_STOP_CHAR.test(char) ? index : nextStop[index + 1];
    const isMarker = char === '?' || char === '#' || (char === '/' && value[index + 1] === '/');
    nextMarker[index] = isMarker ? index : nextMarker[index + 1];
    if (RELATIVE_PATH_CHAR.test(char) || char === '/') {
      relativeEnd[index] = runEnd;
    } else {
      runEnd = index;
      relativeEnd[index] = index;
    }
  }

  return { nextStop, nextMarker, relativeEnd };
}

function isRelativeUrlStart(
  value: string,
  context: EmbeddedUrlScanContext,
  start: number
): boolean {
  if (value[start] === '?' || value[start] === '#') return true;
  if (!RELATIVE_PATH_CHAR.test(value[start] ?? '')) return false;
  const end = context.relativeEnd[start];
  return value[end] === '?' || value[end] === '#';
}

function findEmbeddedUrlStart(
  value: string,
  context: EmbeddedUrlScanContext,
  from: number
): { start: number; kind: EmbeddedUrlKind } | null {
  const length = value.length;

  for (let index = from; index < length; index++) {
    if (isLetter(value[index])) {
      let schemeEnd = index + 1;
      while (isSchemeChar(value[schemeEnd])) schemeEnd++;
      if (
        value[schemeEnd] === ':' &&
        value[schemeEnd + 1] === '/' &&
        value[schemeEnd + 2] === '/'
      ) {
        return { start: index, kind: 'absolute' };
      }
      const boundary = index === 0 || RELATIVE_URL_BOUNDARY.test(value[index - 1]);
      if (boundary && isRelativeUrlStart(value, context, index)) {
        return { start: index, kind: 'relative' };
      }
      index = schemeEnd - 1;
      continue;
    }
    if (isRootRelativeStart(value, index)) return { start: index, kind: 'root' };
    const boundary = index === 0 || RELATIVE_URL_BOUNDARY.test(value[index - 1]);
    if (boundary && isRelativeUrlStart(value, context, index)) {
      return { start: index, kind: 'relative' };
    }
  }
  return null;
}

function remainderContainsUrl(context: EmbeddedUrlScanContext, from: number): boolean {
  return context.nextMarker[from] < context.nextStop[from];
}

const AUTHORITY_STOP_CHAR = /[/?#\s"'<>`]/;

function skipAuthority(value: string, index: number): number {
  while (index < value.length && !AUTHORITY_STOP_CHAR.test(value[index])) index++;
  return index;
}

function findContinuationTokenEnd(value: string, start: number): number {
  let end = start;
  while (end < value.length) {
    const char = value[end];
    if (URL_CONTROL_WHITESPACE_CHAR.test(char)) {
      end++;
      continue;
    }
    if (URL_STOP_CHAR.test(char) || TRAILING_CLOSERS.has(char)) break;
    end++;
  }
  return end;
}

function isQueryContinuationToken(token: string): boolean {
  if (token.startsWith('&')) return true;
  if (token.startsWith('/') || token.startsWith('?') || token.startsWith('#')) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(token)) return false;
  const separator = token.indexOf('&');
  if (separator === -1) return false;
  const head = token.slice(0, separator);
  return !head.includes('?') && !head.includes('#');
}

function findWhitespaceQueryContinuation(
  value: string,
  spaceIndex: number
): { start: number; end: number } | null {
  let tokenStart = spaceIndex;
  while (tokenStart < value.length && URL_WHITESPACE_CHAR.test(value[tokenStart])) tokenStart++;
  if (tokenStart >= value.length) return null;

  let cursor = tokenStart;
  while (cursor < value.length) {
    const tokenEnd = findContinuationTokenEnd(value, cursor);
    if (tokenEnd === cursor) return null;
    const token = value.slice(cursor, tokenEnd);
    if (isQueryContinuationToken(token)) return { start: cursor, end: tokenEnd };
    if (
      token.startsWith('?') ||
      token.startsWith('#') ||
      token.startsWith('/') ||
      /^[a-z][a-z0-9+.-]*:/i.test(token)
    ) {
      return null;
    }
    if (tokenEnd < value.length && TRAILING_CLOSERS.has(value[tokenEnd])) {
      let next = tokenEnd;
      while (
        next < value.length &&
        (TRAILING_CLOSERS.has(value[next]) || TRAILING_PUNCTUATION.has(value[next]))
      ) {
        next++;
      }
      if (next < value.length) {
        if (URL_WHITESPACE_CHAR.test(value[next])) {
          while (next < value.length && URL_WHITESPACE_CHAR.test(value[next])) next++;
          if (next < value.length) {
            cursor = next;
            continue;
          }
        } else if (!URL_STOP_CHAR.test(value[next])) {
          cursor = next;
          continue;
        }
      }
      return null;
    }
    if (tokenEnd >= value.length || !URL_WHITESPACE_CHAR.test(value[tokenEnd])) return null;
    cursor = tokenEnd;
    while (cursor < value.length && URL_WHITESPACE_CHAR.test(value[cursor])) cursor++;
    if (cursor >= value.length) return null;
  }
  return null;
}

function findCloserContinuation(
  value: string,
  from: number
): { prefixEnd: number; tokenEnd: number } | null {
  let index = from;
  while (
    index < value.length &&
    (TRAILING_CLOSERS.has(value[index]) || TRAILING_PUNCTUATION.has(value[index]))
  ) {
    index++;
  }

  while (index < value.length) {
    const char = value[index];
    if (URL_CONTROL_WHITESPACE_CHAR.test(char)) {
      index++;
      continue;
    }
    if (char === ' ') {
      const continuation = findWhitespaceQueryContinuation(value, index);
      if (!continuation) return null;
      const ampIndex = value.indexOf('&', continuation.start);
      if (ampIndex === -1 || ampIndex >= continuation.end) return null;
      return { prefixEnd: ampIndex, tokenEnd: continuation.end };
    }
    if (URL_STOP_CHAR.test(char)) return null;
    if (char === '&') {
      const tokenEnd = findContinuationTokenEnd(value, index);
      return tokenEnd > index ? { prefixEnd: index, tokenEnd } : null;
    }
    if (char === '?' || char === '#') return null;
    if (char === '/' && value[index + 1] === '/') return null;
    if (isLetter(char)) {
      let schemeEnd = index + 1;
      while (isSchemeChar(value[schemeEnd])) schemeEnd++;
      if (
        value[schemeEnd] === ':' &&
        value[schemeEnd + 1] === '/' &&
        value[schemeEnd + 2] === '/'
      ) {
        return null;
      }
      index = schemeEnd;
      continue;
    }
    index++;
  }
  return null;
}

function findEmbeddedUrlEnd(value: string, context: EmbeddedUrlScanContext, start: number): number {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let inQueryOrFragment = false;
  let index = start;

  while (index < value.length) {
    const char = value[index];
    if (inQueryOrFragment && URL_CONTROL_WHITESPACE_CHAR.test(char)) {
      index++;
      continue;
    }
    if (URL_STOP_CHAR.test(char)) {
      if (inQueryOrFragment && URL_WHITESPACE_CHAR.test(char)) {
        const continuation = findWhitespaceQueryContinuation(value, index);
        if (continuation) {
          index = continuation.end;
          continue;
        }
      }
      break;
    }
    if (char === '(') {
      parenDepth++;
    } else if (char === ')') {
      if (parenDepth === 0) break;
      parenDepth--;
    } else if (char === '[') {
      bracketDepth++;
    } else if (char === ']') {
      if (bracketDepth === 0) break;
      bracketDepth--;
    } else if (char === '{') {
      braceDepth++;
    } else if (char === '}') {
      if (braceDepth === 0) break;
      braceDepth--;
    } else if (char === '?' || char === '#') {
      inQueryOrFragment = true;
    } else if (EMBEDDED_URL_DELIMITERS.has(char)) {
      const isSchemeSeparator =
        char === ':' && value[index + 1] === '/' && value[index + 2] === '/';
      if (
        !isSchemeSeparator &&
        !inQueryOrFragment &&
        index > start &&
        remainderContainsUrl(context, index + 1)
      ) {
        break;
      }
    }
    index++;
  }

  return index;
}

function findNestedUrlScanStart(value: string, kind: EmbeddedUrlKind): number {
  if (kind === 'absolute') {
    const schemeSeparator = value.indexOf('://');
    if (schemeSeparator !== -1) return skipAuthority(value, schemeSeparator + 3);
  } else if (kind === 'root' && value.startsWith('//')) {
    return skipAuthority(value, 2);
  } else if (kind === 'relative') {
    const marker = value.search(/[?#]/);
    return marker === -1 ? value.length : marker + 1;
  }
  return 1;
}

function hasQueryOrFragment(value: string): boolean {
  return value.includes('?') || value.includes('#');
}

function sanitizeQueryContinuation(continuation: string): string {
  const normalized = stripUrlControlWhitespace(continuation);
  const fragmentStart = normalized.indexOf('#');
  const querySegment = fragmentStart === -1 ? normalized : normalized.slice(0, fragmentStart);
  const rawFragment = fragmentStart === -1 ? '' : normalized.slice(fragmentStart + 1);
  const searchParams = querySegment.startsWith('&') ? querySegment.slice(1) : querySegment;
  if (!hasSensitiveQuery(searchParams, 0) && !hasSensitiveFragment(rawFragment)) {
    return continuation;
  }
  const sanitizedQuery = sanitizeAnalyticsUrl('', '', searchParams, '');
  const sanitizedFragment = sanitizeAnalyticsUrl('', '', '', rawFragment);
  const queryPrefix = sanitizedQuery.startsWith('?') ? `&${sanitizedQuery.slice(1)}` : '';
  const fragmentSuffix = sanitizedFragment.startsWith('#') ? sanitizedFragment : '';
  return `${queryPrefix}${fragmentSuffix}`;
}

function sanitizeEmbeddedUrls(value: string, from = 0, depth = 0): string {
  const context = createEmbeddedUrlScanContext(value);
  let result = value.slice(0, from);
  let cursor = from;

  while (cursor < value.length) {
    const candidate = findEmbeddedUrlStart(value, context, cursor);
    if (!candidate) break;
    const rawEnd = findEmbeddedUrlEnd(value, context, candidate.start);
    const end = Math.max(rawEnd, candidate.start + 1);
    const rawSegment = value.slice(candidate.start, rawEnd);
    const [rawUrl, suffix] = splitTrailingPunctuation(rawSegment);
    const nestedStart = findNestedUrlScanStart(rawUrl, candidate.kind);
    let url = rawUrl;
    if (nestedStart < rawUrl.length) {
      if (depth < MAX_EMBEDDED_URL_DEPTH) {
        url = sanitizeEmbeddedUrls(rawUrl, nestedStart, depth + 1);
      } else {
        const marker = rawUrl.search(/[?#]/);
        if (marker !== -1) url = rawUrl.slice(0, marker);
      }
    }
    const sanitized =
      candidate.kind === 'relative' ? sanitizeRelativeUrl(url) : sanitizeEmbeddedUrl(url);
    let nextCursor = end;
    let closerContinuation = '';
    if (
      hasQueryOrFragment(rawSegment) &&
      nextCursor < value.length &&
      TRAILING_CLOSERS.has(value[nextCursor])
    ) {
      while (nextCursor < value.length) {
        let prefixEnd: number;
        let tokenEnd: number;
        if (TRAILING_CLOSERS.has(value[nextCursor])) {
          const continuation = findCloserContinuation(value, nextCursor);
          if (!continuation) break;
          prefixEnd = continuation.prefixEnd;
          tokenEnd = continuation.tokenEnd;
        } else if (URL_WHITESPACE_CHAR.test(value[nextCursor])) {
          const continuation = findWhitespaceQueryContinuation(value, nextCursor);
          if (!continuation) break;
          const ampIndex = value.indexOf('&', continuation.start);
          if (ampIndex === -1 || ampIndex >= continuation.end) break;
          prefixEnd = ampIndex;
          tokenEnd = continuation.end;
        } else {
          break;
        }
        const prefix = value.slice(nextCursor, prefixEnd);
        const continuationValue = value.slice(prefixEnd, tokenEnd);
        const nestedContinuation =
          depth < MAX_EMBEDDED_URL_DEPTH
            ? sanitizeEmbeddedUrls(continuationValue, 0, depth + 1)
            : continuationValue;
        closerContinuation += `${prefix}${sanitizeQueryContinuation(nestedContinuation)}`;
        nextCursor = tokenEnd;
      }
    }
    result += `${value.slice(cursor, candidate.start)}${sanitized}${suffix}${closerContinuation}`;
    cursor = nextCursor;
  }

  return cursor < value.length ? `${result}${value.slice(cursor)}` : result;
}

const UNICODE_EMAIL_CHAR_PATTERN = /^[\p{L}\p{N}\p{M}]$/u;
const UNICODE_LETTER_PATTERN = /^\p{L}$/u;

function isAsciiEmailLocalStartCharCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 37 ||
    code === 43 ||
    code === 45 ||
    code === 46 ||
    code === 95
  );
}

function isAsciiEmailLocalCharCode(code: number): boolean {
  return (
    isAsciiEmailLocalStartCharCode(code) ||
    code === 33 ||
    code === 35 ||
    code === 36 ||
    code === 38 ||
    code === 39 ||
    code === 42 ||
    code === 47 ||
    code === 61 ||
    code === 63 ||
    code === 94 ||
    code === 96 ||
    code === 123 ||
    code === 124 ||
    code === 125 ||
    code === 126
  );
}

function isAsciiEmailDomainLabelCharCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 45
  );
}

function emailUnicodeCharLength(value: string, index: number): number {
  const codePoint = value.codePointAt(index);
  if (codePoint === undefined || codePoint < 0x80) return 0;
  const char = String.fromCodePoint(codePoint);
  return UNICODE_EMAIL_CHAR_PATTERN.test(char) ? char.length : 0;
}

function emailLocalStartCharStep(value: string, index: number): number {
  const code = value.charCodeAt(index);
  if (code < 0x80) return isAsciiEmailLocalStartCharCode(code) ? 1 : 0;
  return emailUnicodeCharLength(value, index);
}

function emailLocalCharStep(value: string, index: number): number {
  const code = value.charCodeAt(index);
  if (code < 0x80) return isAsciiEmailLocalCharCode(code) ? 1 : 0;
  return emailUnicodeCharLength(value, index);
}

function emailDomainLabelCharStep(value: string, index: number): number {
  const code = value.charCodeAt(index);
  if (code < 0x80) return isAsciiEmailDomainLabelCharCode(code) ? 1 : 0;
  return emailUnicodeCharLength(value, index);
}

function matchQuotedEmailLocalEnd(value: string, start: number): number | null {
  if (value.charCodeAt(start) !== 34) return null;
  let index = start + 1;
  while (index < value.length) {
    const code = value.charCodeAt(index);
    if (code === 92) {
      if (index + 1 >= value.length) return null;
      index += 2;
      continue;
    }
    if (code === 34) return index + 1;
    if (code === 10 || code === 13) return null;
    index++;
  }
  return null;
}

function isQuotedEmailBoundary(value: string, index: number): boolean {
  if (index === 0) return true;
  const previous = value.charCodeAt(index - 1);
  if (previous === 34 || previous === 92) return false;
  return emailLocalCharStep(value, index - 1) === 0;
}

function isEscapedQuotedEmailBoundary(
  value: string,
  quoteIndex: number,
  openingBackslashRun: number
): boolean {
  const previousIndex = quoteIndex - openingBackslashRun - 1;
  if (previousIndex < 0) return true;
  return emailLocalCharStep(value, previousIndex) === 0;
}

function findEscapedQuotedEmailEnd(
  value: string,
  start: number
): { end: number | null; scannedUntil: number } {
  let index = start + 1;
  while (index < value.length) {
    const code = value.charCodeAt(index);
    if (code === 10 || code === 13) return { end: null, scannedUntil: index };
    if (code === 92) {
      let runEnd = index + 1;
      while (runEnd < value.length && value.charCodeAt(runEnd) === 92) runEnd++;
      if (runEnd < value.length && value.charCodeAt(runEnd) === 34) {
        if ((runEnd - index) % 2 === 1) {
          if (value.charCodeAt(runEnd + 1) === 64) {
            const matchEnd = matchEmailDomainEnd(value, runEnd + 2);
            if (matchEnd !== null) return { end: matchEnd, scannedUntil: matchEnd };
          }
          if (runEnd - index === 1) return { end: null, scannedUntil: runEnd };
          index = runEnd + 1;
          continue;
        }
        return { end: null, scannedUntil: runEnd };
      }
      index = runEnd;
      continue;
    }
    if (code === 34) return { end: null, scannedUntil: index };
    index++;
  }
  return { end: null, scannedUntil: value.length };
}

function isValidEmailTld(label: string): boolean {
  if (label.startsWith('-') || label.endsWith('-')) return false;
  let codePointCount = 0;
  let hasLetter = false;
  for (const char of label) {
    codePointCount++;
    if (UNICODE_LETTER_PATTERN.test(char)) hasLetter = true;
  }
  return codePointCount >= 2 && hasLetter;
}

function matchEmailDomainEnd(value: string, start: number): number | null {
  const labels: { end: number; trimmedEnd: number }[] = [];
  let index = start;
  while (index < value.length) {
    const labelStart = index;
    let lastNonHyphenEnd = index;
    while (index < value.length) {
      const step = emailDomainLabelCharStep(value, index);
      if (step === 0) break;
      const isHyphen = value.charCodeAt(index) === 45;
      index += step;
      if (!isHyphen) lastNonHyphenEnd = index;
    }
    if (index === labelStart) break;
    labels.push({ end: index, trimmedEnd: lastNonHyphenEnd });
    if (index >= value.length || value.charCodeAt(index) !== 46) break;
    if (index + 1 >= value.length || emailDomainLabelCharStep(value, index + 1) === 0) break;
    index++;
  }
  if (labels.length < 2) return null;

  for (let labelIndex = labels.length - 1; labelIndex >= 1; labelIndex--) {
    const labelStart = labels[labelIndex - 1].end + 1;
    const labelEnd = labels[labelIndex].trimmedEnd;
    if (labelEnd > labelStart && isValidEmailTld(value.slice(labelStart, labelEnd))) {
      return labelEnd;
    }
  }
  return null;
}

function redactEmailAddresses(value: string): string {
  if (!value.includes('@') && !value.includes('%40')) return value;

  const length = value.length;
  let index = 0;
  let copiedUntil = 0;
  let result = '';
  let backslashRun = 0;
  let insideQuote = false;
  let escapedQuoteFailureUntil = 0;

  while (index < length) {
    const code = value.charCodeAt(index);
    if (code === 92) {
      backslashRun++;
      index++;
      continue;
    }
    const openingBackslashRun = backslashRun;
    const escapedQuote = code === 34 && backslashRun % 2 === 1;
    backslashRun = 0;

    if (code === 34) {
      if (escapedQuote) {
        if (
          index >= escapedQuoteFailureUntil &&
          isEscapedQuotedEmailBoundary(value, index, openingBackslashRun)
        ) {
          const scan = findEscapedQuotedEmailEnd(value, index);
          if (scan.end !== null) {
            const redactStart = index - openingBackslashRun;
            result += `${value.slice(copiedUntil, redactStart)}${EMAIL_REDACTION}`;
            copiedUntil = scan.end;
            index = scan.end;
            continue;
          }
          escapedQuoteFailureUntil = scan.scannedUntil;
        }
        index++;
        continue;
      }
      const quotedEnd = matchQuotedEmailLocalEnd(value, index);
      if (quotedEnd !== null && quotedEnd < length && value.charCodeAt(quotedEnd) === 64) {
        const canStartQuotedEmail =
          !insideQuote ||
          (isQuotedEmailBoundary(value, index) &&
            !/^\s|\s$/.test(value.slice(index + 1, quotedEnd - 1)));
        if (canStartQuotedEmail) {
          const matchEnd = matchEmailDomainEnd(value, quotedEnd + 1);
          if (matchEnd !== null) {
            result += `${value.slice(copiedUntil, index)}${EMAIL_REDACTION}`;
            copiedUntil = matchEnd;
            index = matchEnd;
            continue;
          }
        }
      }
      if (insideQuote) {
        insideQuote = false;
      } else if (quotedEnd !== null) {
        insideQuote = true;
      }
      index++;
      continue;
    }

    if (emailLocalStartCharStep(value, index) === 0) {
      index++;
      continue;
    }

    const runStart = index;
    let runEnd = index;
    while (runEnd < length) {
      const step = emailLocalCharStep(value, runEnd);
      if (step === 0) break;
      runEnd += step;
    }

    let domainEnd = -1;

    if (runEnd < length && value.charCodeAt(runEnd) === 64) {
      const matchEnd = matchEmailDomainEnd(value, runEnd + 1);
      if (matchEnd !== null) domainEnd = matchEnd;
    }

    if (domainEnd === -1) {
      let cursor = runStart + 1;
      while (cursor + 2 < runEnd) {
        if (
          value.charCodeAt(cursor) === 37 &&
          value.charCodeAt(cursor + 1) === 52 &&
          value.charCodeAt(cursor + 2) === 48
        ) {
          const matchEnd = matchEmailDomainEnd(value, cursor + 3);
          if (matchEnd !== null) domainEnd = matchEnd;
          cursor += 3;
          continue;
        }
        cursor++;
      }
    }

    if (domainEnd === -1) {
      index = runEnd;
      continue;
    }

    result += `${value.slice(copiedUntil, runStart)}${EMAIL_REDACTION}`;
    copiedUntil = domainEnd;
    index = domainEnd;
  }

  return copiedUntil === 0 ? value : `${result}${value.slice(copiedUntil)}`;
}

function sanitizeTextString(value: string): string {
  return redactEmailAddresses(sanitizeEmbeddedUrls(sanitizeAnalyticsText(value)));
}

function sanitizeTextValue(value: unknown): unknown {
  return typeof value === 'string' ? sanitizeTextString(value) : value;
}

function isDirectUrlAttributeValue(value: string): boolean {
  const normalized = stripUrlControlWhitespace(value);
  if (normalized.startsWith('/')) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(normalized)) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(normalized)) {
    return !normalized.includes('://') && !/[()[\]{}|\\]/.test(normalized);
  }
  return PATH_RELATIVE_URL_PATTERN.test(normalized);
}

function isSrcsetAttributeKey(key: string): boolean {
  return (
    key === 'srcset' ||
    key === 'imagesrcset' ||
    key === 'attr__srcset' ||
    key === 'attr__imagesrcset'
  );
}

function sanitizeSrcsetValue(value: string): string {
  let result = '';
  let index = 0;

  while (index < value.length) {
    const separatorStart = index;
    while (index < value.length && (value[index] === ',' || /\s/.test(value[index]))) index++;
    result += value.slice(separatorStart, index);
    if (index >= value.length) break;

    const urlStart = index;
    while (index < value.length && !/\s/.test(value[index])) index++;
    let urlEnd = index;
    let trailingCommas = '';
    while (urlEnd > urlStart && value[urlEnd - 1] === ',') {
      urlEnd--;
      trailingCommas += ',';
    }
    const rawUrl = value.slice(urlStart, urlEnd);
    result += rawUrl ? sanitizeDirectUrlValue(rawUrl) : '';
    result += trailingCommas;
    if (trailingCommas) continue;

    const descriptorStart = index;
    while (index < value.length && value[index] !== ',') index++;
    result += value.slice(descriptorStart, index);
    if (index < value.length) {
      result += ',';
      index++;
    }
  }

  return result;
}

function sanitizeDirectUrlValue(value: string): string {
  const descriptorSuffix = /(?:\s+\d+(?:\.\d+)?[wx])+$/.exec(value);
  if (descriptorSuffix) {
    const url = value.slice(0, descriptorSuffix.index);
    const sanitized = sanitizeDirectUrlValue(url);
    return `${sanitized}${descriptorSuffix[0]}`;
  }
  if (value.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(value)) {
    const kind: EmbeddedUrlKind = value.startsWith('/') ? 'root' : 'absolute';
    const nestedStart = findNestedUrlScanStart(value, kind);
    const withNested =
      nestedStart < value.length ? sanitizeEmbeddedUrls(value, nestedStart) : value;
    return sanitizeEmbeddedUrl(withNested);
  }
  const nestedStart = findNestedUrlScanStart(value, 'relative');
  const withNested = nestedStart < value.length ? sanitizeEmbeddedUrls(value, nestedStart) : value;
  return sanitizeRelativeUrl(withNested);
}

function sanitizeAttributeValue(key: string, value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmedStart = value.trimStart();
  const leading = value.slice(0, value.length - trimmedStart.length);
  const trimmed = trimmedStart.trimEnd();
  const trailing = trimmedStart.slice(trimmed.length);
  if (!trimmed) return sanitizeTextString(value);
  if (isSrcsetAttributeKey(key)) {
    return `${leading}${sanitizeTextString(sanitizeSrcsetValue(trimmed))}${trailing}`;
  }
  if (!isDirectUrlAttributeValue(trimmed)) return sanitizeTextString(value);
  return `${leading}${sanitizeTextString(sanitizeDirectUrlValue(trimmed))}${trailing}`;
}

function sanitizeAttributes(attributes: Properties): Properties {
  let changed = false;
  const sanitized: Properties = { ...attributes };

  for (const [key, attributeValue] of Object.entries(attributes)) {
    if (!key.startsWith('attr__')) continue;
    const value = sanitizeAttributeValue(key, attributeValue);
    if (value !== attributeValue) {
      sanitized[key] = value;
      changed = true;
    }
  }

  return changed ? sanitized : attributes;
}

function sanitizeElement(element: unknown): unknown {
  if (!isRecord(element)) return element;

  let changed = false;
  const sanitized: Properties = { ...element };

  if (isRecord(element.attributes)) {
    const attributes = sanitizeAttributes(element.attributes);
    if (attributes !== element.attributes) {
      sanitized.attributes = attributes;
      changed = true;
    }
  }

  for (const [key, elementValue] of Object.entries(element)) {
    if (key === 'attributes') continue;
    if (
      key.startsWith('attr__') ||
      BARE_ELEMENT_URL_ATTRIBUTE_KEYS.has(key) ||
      isSrcsetAttributeKey(key)
    ) {
      const value = sanitizeAttributeValue(key, elementValue);
      if (value !== elementValue) {
        sanitized[key] = value;
        changed = true;
      }
      continue;
    }
    if (TEXT_PROPERTY_KEYS.has(key)) {
      const value = sanitizeTextValue(elementValue);
      if (value !== elementValue) {
        sanitized[key] = value;
        changed = true;
      }
    }
  }

  return changed ? sanitized : element;
}

function sanitizeElements(elements: unknown): unknown {
  if (!Array.isArray(elements)) return elements;
  let changed = false;
  const sanitized = elements.map(element => {
    const next = sanitizeElement(element);
    if (next !== element) changed = true;
    return next;
  });
  return changed ? sanitized : elements;
}

function decodeValue(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function sanitizeMaybeEncodedUrl(value: unknown): unknown {
  if (typeof value !== 'string') return value;

  const sanitized = sanitizeAnalyticsUrlValue(value);
  if (sanitized !== value) return sanitized;

  const decoded = decodeValue(value);
  if (decoded === null || decoded === value) return value;

  const sanitizedDecoded = sanitizeAnalyticsUrlValue(decoded);
  if (sanitizedDecoded === decoded) return value;

  return encodeURIComponent(String(sanitizedDecoded));
}

function sanitizeInitialPersonInfoRecord(info: Properties): Properties {
  let changed = false;
  const sanitized: Properties = { ...info };

  for (const key of INITIAL_PERSON_INFO_URL_KEYS) {
    if (!(key in info)) continue;
    const value = sanitizeMaybeEncodedUrl(info[key]);
    if (value !== info[key]) {
      sanitized[key] = value;
      changed = true;
    }
  }

  return changed ? sanitized : info;
}

function sanitizeInitialPersonInfo(value: unknown): unknown {
  if (isRecord(value)) return sanitizeInitialPersonInfoRecord(value);
  if (typeof value !== 'string') return value;

  const decoded = decodeValue(value);
  const candidates = decoded === null || decoded === value ? [value] : [value, decoded];

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (!isRecord(parsed)) continue;
      const sanitized = sanitizeInitialPersonInfoRecord(parsed);
      if (sanitized === parsed) return value;
      const serialized = JSON.stringify(sanitized);
      return candidate === value ? serialized : encodeURIComponent(serialized);
    } catch {
      continue;
    }
  }

  return sanitizeMaybeEncodedUrl(value);
}

function isIdentityPropertyKey(key: string): boolean {
  return IDENTITY_PROPERTY_KEYS.has(key.toLowerCase());
}

function sanitizePersonPropertyArray(values: unknown[]): unknown {
  let changed = false;
  const sanitized = values.map(value => {
    const next = Array.isArray(value)
      ? sanitizePersonPropertyArray(value)
      : isRecord(value)
        ? sanitizePersonProperties(value)
        : value;
    if (next !== value) changed = true;
    return next;
  });
  return changed ? sanitized : values;
}

function sanitizePersonProperties(properties: Properties): Properties;
function sanitizePersonProperties(value: unknown): unknown;
function sanitizePersonProperties(value: unknown): unknown {
  if (!isRecord(value)) return value;

  let changed = false;
  const sanitized: Properties = {};

  for (const [key, propertyValue] of Object.entries(value)) {
    if (isIdentityPropertyKey(key)) {
      changed = true;
      continue;
    }
    let next = sanitizeProperty(key, propertyValue);
    if (isRecord(next)) next = sanitizePersonProperties(next);
    else if (Array.isArray(next)) next = sanitizePersonPropertyArray(next);
    if (next !== propertyValue) {
      changed = true;
    }
    sanitized[key] = next;
  }

  return changed ? sanitized : value;
}

function sanitizeProperty(key: string, value: unknown): unknown {
  if (URL_PROPERTY_KEYS.has(key)) {
    return sanitizeAnalyticsUrlValue(value);
  }
  if (key.startsWith('attr__')) {
    return sanitizeAttributeValue(key, value);
  }
  if (PATH_PROPERTY_KEYS.has(key)) {
    return typeof value === 'string' ? sanitizeAnalyticsPathname(value) : value;
  }
  if (TEXT_PROPERTY_KEYS.has(key)) {
    return sanitizeTextValue(value);
  }
  if (key === '$initial_person_info') {
    return sanitizeInitialPersonInfo(value);
  }
  if (key === '$set' || key === '$set_once') {
    return sanitizePersonProperties(value);
  }
  if (key === '$elements') {
    return sanitizeElements(value);
  }
  return value;
}

function sanitizeProperties(properties: Properties): Properties {
  let changed = false;
  const sanitized: Properties = {};

  for (const [key, value] of Object.entries(properties)) {
    if (isIdentityPropertyKey(key)) {
      changed = true;
      continue;
    }
    const next = sanitizeProperty(key, value);
    if (next !== value) {
      changed = true;
    }
    sanitized[key] = next;
  }

  return changed ? sanitized : properties;
}

export function sanitizePostHogEvent(event: null): null;
export function sanitizePostHogEvent(event: CaptureResult): CaptureResult;
export function sanitizePostHogEvent(event: CaptureResult | null): CaptureResult | null;
export function sanitizePostHogEvent(event: CaptureResult | null): CaptureResult | null {
  if (!event) return event;

  let changed = false;
  const sanitized: CaptureResult = { ...event };

  if (event.properties) {
    const properties = sanitizeProperties(event.properties);
    if (properties !== event.properties) {
      sanitized.properties = properties;
      changed = true;
    }
  }

  if (event.$set) {
    const set = sanitizePersonProperties(event.$set);
    if (set !== event.$set) {
      sanitized.$set = set;
      changed = true;
    }
  }

  if (event.$set_once) {
    const setOnce = sanitizePersonProperties(event.$set_once);
    if (setOnce !== event.$set_once) {
      sanitized.$set_once = setOnce;
      changed = true;
    }
  }

  return changed ? sanitized : event;
}
