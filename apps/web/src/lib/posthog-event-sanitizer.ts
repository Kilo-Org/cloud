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
// Percent-encoded emails can be nested through several serialization layers
// before they reach `before_send`, so decode a bounded number of layers first.
const MAX_EMAIL_ENCODING_DEPTH = 8;
// Quantifiers are bounded to RFC address lengths so long tokens without a
// separator cannot trigger quadratic backtracking in `before_send`.
const EMAIL_ADDRESS_PATTERN = /[A-Za-z0-9._%+/=?-]{1,256}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,64}/y;
const REDACTED_EMAIL = '[redacted-email]';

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

function hexDigitValue(charCode: number): number {
  if (charCode >= 48 && charCode <= 57) return charCode - 48;
  if (charCode >= 65 && charCode <= 70) return charCode - 55;
  if (charCode >= 97 && charCode <= 102) return charCode - 87;
  return -1;
}

function isEmailLocalChar(charCode: number): boolean {
  return (
    (charCode >= 48 && charCode <= 57) ||
    (charCode >= 65 && charCode <= 90) ||
    (charCode >= 97 && charCode <= 122) ||
    charCode === 37 || // %
    charCode === 43 || // +
    charCode === 45 || // -
    charCode === 46 || // .
    charCode === 95 // _
  );
}

// Bytes that may be percent-decoded before scanning for emails. `/`, `=`, and
// `?` are also valid local-part characters and are only treated as URL
// delimiters when they occupy a clear URL-delimiter position.
const DECODABLE_EMAIL_DELIMITERS = new Set([
  9,
  10,
  13,
  32, // whitespace
  47, // /
  61, // =
  63, // ?
]);

function isDecodableEmailCharCode(charCode: number): boolean {
  return (
    charCode === 64 || // @
    isEmailLocalChar(charCode) ||
    DECODABLE_EMAIL_DELIMITERS.has(charCode)
  );
}

function isUrlDelimiterCharCode(charCode: number): boolean {
  return charCode === 47 || charCode === 61 || charCode === 63;
}

function isEmailTokenBoundary(charCode: number): boolean {
  return (
    charCode <= 32 ||
    charCode === 34 || // "
    charCode === 39 || // '
    charCode === 40 || // (
    charCode === 41 || // )
    charCode === 44 || // ,
    charCode === 59 || // ;
    charCode === 60 || // <
    charCode === 62 || // >
    charCode === 91 || // [
    charCode === 92 || // \
    charCode === 93 || // ]
    charCode === 94 || // ^
    charCode === 96 || // `
    charCode === 123 || // {
    charCode === 124 || // |
    charCode === 125 // }
  );
}

function isUrlValueStartCharCode(charCode: number): boolean {
  return charCode === 38 || charCode === 61 || charCode === 63; // & = ?
}

function hasQueryKeyValueAhead(decoded: string, questionIndex: number): boolean {
  let keyLength = 0;
  for (let index = questionIndex + 1; index < decoded.length; index++) {
    const charCode = decoded.charCodeAt(index);
    if (charCode === 61) return keyLength > 0; // =
    if (
      charCode === 64 || // @
      charCode === 38 || // &
      charCode === 47 || // /
      charCode === 63 || // ?
      isEmailTokenBoundary(charCode)
    ) {
      return false;
    }
    keyLength += 1;
    if (keyLength > 64) return false;
  }
  return false;
}

// Percent-decoded `/`, `=`, and `?` are valid RFC 5322 atext local-part
// characters. They only act as URL delimiters in an unambiguous structural
// position: a decoded leading `/` starts a path value (and later decoded `/`
// stay path separators in that value), and a decoded `?`/`=` pair in a URL path
// starts a query key/value pair. Anywhere else they remain part of the local
// part so encoded punctuation cannot split or skip redaction.
function computeUrlDelimiterMap(decoded: string, percentDecoded: boolean[] | null): boolean[] {
  const urlDelimiter: boolean[] = new Array(decoded.length).fill(false);
  let urlContext = false;
  let encodedPath = false;
  let atTokenStart = true;
  let queryState: 'none' | 'key' | 'value' = 'none';
  let encodedQueryKey = false;

  for (let index = 0; index < decoded.length; index++) {
    const charCode = decoded.charCodeAt(index);
    if (isEmailTokenBoundary(charCode)) {
      urlContext = false;
      encodedPath = false;
      atTokenStart = true;
      queryState = 'none';
      encodedQueryKey = false;
      continue;
    }

    if (
      charCode === 58 && // :
      decoded.charCodeAt(index + 1) === 47 &&
      decoded.charCodeAt(index + 2) === 47
    ) {
      urlContext = true;
    }

    const prevCharCode = decoded.charCodeAt(index - 1);
    const atValueStart = atTokenStart || isUrlValueStartCharCode(prevCharCode);
    const encoded = percentDecoded?.[index] === true;

    if (charCode === 38) {
      // & starts the next query key, and is never a local-part character.
      queryState = 'key';
      encodedQueryKey = false;
      encodedPath = false;
      atTokenStart = false;
      continue;
    }

    if (isUrlDelimiterCharCode(charCode)) {
      if (!encoded) {
        urlDelimiter[index] = true;
        encodedPath = false;
        encodedQueryKey = false;
        if (charCode === 47) {
          if (atValueStart) urlContext = true;
          queryState = 'none';
        } else if (charCode === 63) {
          queryState = 'key';
        } else {
          queryState = 'value';
        }
      } else if (charCode === 47) {
        if (atValueStart) {
          urlDelimiter[index] = true;
          urlContext = true;
          encodedPath = true;
          queryState = 'none';
          encodedQueryKey = false;
        } else if (encodedPath) {
          urlDelimiter[index] = true;
        }
      } else if (charCode === 63) {
        if (queryState === 'none' && urlContext && hasQueryKeyValueAhead(decoded, index)) {
          urlDelimiter[index] = true;
          queryState = 'key';
          encodedQueryKey = true;
          encodedPath = false;
        }
      } else if (queryState === 'key' && encodedQueryKey) {
        urlDelimiter[index] = true;
        queryState = 'value';
        encodedQueryKey = false;
        encodedPath = false;
      }
    }
    atTokenStart = false;
  }
  return urlDelimiter;
}

function isEmailLocalScanChar(decoded: string, index: number, urlDelimiter: boolean[]): boolean {
  const charCode = decoded.charCodeAt(index);
  if (isEmailLocalChar(charCode)) return true;
  return isUrlDelimiterCharCode(charCode) && !urlDelimiter[index];
}

interface DecodedEmailLayer {
  text: string;
  // `boundaries[i]` is the original string offset where decoded character `i` starts.
  boundaries: number[];
  percentDecoded: boolean[];
  changed: boolean;
}

function decodeEmailLayer(
  text: string,
  boundaries: number[] | null,
  percentDecoded: boolean[] | null
): DecodedEmailLayer {
  const output: string[] = [];
  const nextBoundaries: number[] = [];
  const nextPercentDecoded: boolean[] = [];
  let changed = false;
  let index = 0;

  while (index < text.length) {
    const boundary = boundaries ? boundaries[index] : index;
    const wasPercentDecoded = percentDecoded ? percentDecoded[index] : false;
    if (text.charCodeAt(index) === 37 && index + 2 < text.length) {
      const high = hexDigitValue(text.charCodeAt(index + 1));
      const low = hexDigitValue(text.charCodeAt(index + 2));
      if (high !== -1 && low !== -1) {
        const decodedCharCode = high * 16 + low;
        if (isDecodableEmailCharCode(decodedCharCode)) {
          output.push(String.fromCharCode(decodedCharCode));
          nextBoundaries.push(boundary);
          nextPercentDecoded.push(true);
          changed = true;
          index += 3;
          continue;
        }
      }
    }
    output.push(text[index]);
    nextBoundaries.push(boundary);
    nextPercentDecoded.push(wasPercentDecoded);
    index += 1;
  }
  nextBoundaries.push(boundaries ? boundaries[text.length] : text.length);
  nextPercentDecoded.push(false);
  return {
    text: output.join(''),
    boundaries: nextBoundaries,
    percentDecoded: nextPercentDecoded,
    changed,
  };
}

function redactEmailAddresses(value: string): string {
  // An encoded `@` always ends in `40`, so neither form can be present otherwise.
  if (!value.includes('@') && !value.includes('40')) return value;

  let decoded = value;
  let boundaries: number[] | null = null;
  let percentDecoded: boolean[] | null = null;
  for (let depth = 0; depth < MAX_EMAIL_ENCODING_DEPTH && decoded.includes('%'); depth++) {
    const layer = decodeEmailLayer(decoded, boundaries, percentDecoded);
    if (!layer.changed) break;
    decoded = layer.text;
    boundaries = layer.boundaries;
    percentDecoded = layer.percentDecoded;
  }
  if (!decoded.includes('@')) return value;

  const urlDelimiter = computeUrlDelimiterMap(decoded, percentDecoded);

  let result = '';
  let originalCursor = 0;
  let searchFrom = 0;
  let matchedUntil = 0;
  let at = decoded.indexOf('@', searchFrom);
  while (at !== -1) {
    let localStart = at;
    const earliestLocalStart = Math.max(matchedUntil, at - 256);
    while (
      localStart > earliestLocalStart &&
      isEmailLocalScanChar(decoded, localStart - 1, urlDelimiter)
    ) {
      localStart -= 1;
    }
    if (localStart === at) {
      searchFrom = at + 1;
      at = decoded.indexOf('@', searchFrom);
      continue;
    }

    EMAIL_ADDRESS_PATTERN.lastIndex = localStart;
    const match = EMAIL_ADDRESS_PATTERN.exec(decoded);
    if (!match) {
      searchFrom = at + 1;
      at = decoded.indexOf('@', searchFrom);
      continue;
    }

    const matchEnd = localStart + match[0].length;
    const originalStart = boundaries ? boundaries[localStart] : localStart;
    const originalEnd = boundaries ? boundaries[matchEnd] : matchEnd;
    result += `${value.slice(originalCursor, originalStart)}${REDACTED_EMAIL}`;
    originalCursor = originalEnd;
    matchedUntil = matchEnd;
    searchFrom = matchEnd;
    at = decoded.indexOf('@', searchFrom);
  }
  return originalCursor === 0 ? value : `${result}${value.slice(originalCursor)}`;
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

function sanitizePersonProperties(properties: Properties): Properties;
function sanitizePersonProperties(value: unknown): unknown;
function sanitizePersonProperties(value: unknown): unknown {
  if (!isRecord(value)) return value;

  let changed = false;
  const sanitized: Properties = { ...value };

  for (const [key, propertyValue] of Object.entries(value)) {
    const next = sanitizeProperty(key, propertyValue);
    if (next !== propertyValue) {
      sanitized[key] = next;
      changed = true;
    }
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
  const sanitized: Properties = { ...properties };

  for (const [key, value] of Object.entries(properties)) {
    const next = sanitizeProperty(key, value);
    if (next !== value) {
      sanitized[key] = next;
      changed = true;
    }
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
