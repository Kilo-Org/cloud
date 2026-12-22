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
  if (isProtocolRelative || value.startsWith('/')) {
    try {
      const url = new URL(value, 'https://example.test');
      const origin = isProtocolRelative ? `//${url.host}` : '';
      return sanitizeAnalyticsUrl(
        origin,
        url.pathname,
        url.searchParams.toString(),
        url.hash.slice(1)
      );
    } catch {
      return value;
    }
  }

  const sanitized = sanitizeAnalyticsUrlValue(value);
  return typeof sanitized === 'string' ? sanitized : value;
}

function sanitizeRelativeUrl(value: string): string {
  if (value.startsWith('?')) {
    const fragmentStart = value.indexOf('#');
    const searchParams = fragmentStart === -1 ? value.slice(1) : value.slice(1, fragmentStart);
    const fragment = fragmentStart === -1 ? '' : value.slice(fragmentStart + 1);
    if (!hasSensitiveQuery(searchParams, 0) && !hasSensitiveFragment(fragment)) return value;
    return sanitizeAnalyticsUrl('', '', searchParams, fragment);
  }

  if (value.startsWith('#')) {
    const fragment = value.slice(1);
    if (!hasSensitiveFragment(fragment)) return value;
    return sanitizeAnalyticsUrl('', '', '', fragment);
  }

  const fragmentStart = value.indexOf('#');
  const beforeFragment = fragmentStart === -1 ? value : value.slice(0, fragmentStart);
  const fragment = fragmentStart === -1 ? '' : value.slice(fragmentStart + 1);
  const queryStart = beforeFragment.indexOf('?');
  const path = queryStart === -1 ? beforeFragment : beforeFragment.slice(0, queryStart);
  const searchParams = queryStart === -1 ? '' : beforeFragment.slice(queryStart + 1);
  const sanitizedPath = sanitizeAnalyticsText(path);
  const isSensitive = isSensitivePath(path);
  if (
    sanitizedPath === path &&
    !isSensitive &&
    !hasSensitiveQuery(searchParams, 0) &&
    !hasSensitiveFragment(fragment)
  ) {
    return value;
  }
  return sanitizeAnalyticsUrl('', sanitizedPath, searchParams, fragment);
}

type EmbeddedUrlKind = 'absolute' | 'root' | 'relative';

function isLetter(char: string | undefined): boolean {
  return char !== undefined && /[a-z]/i.test(char);
}

function isSchemeChar(char: string | undefined): boolean {
  return char !== undefined && /[a-z0-9+.-]/i.test(char);
}

function hasSchemePrefix(value: string, start: number): boolean {
  if (!isLetter(value[start])) return false;
  let index = start + 1;
  while (isSchemeChar(value[index])) index++;
  return value[index] === ':' && value[index + 1] === '/' && value[index + 2] === '/';
}

function isRootRelativeStart(value: string, index: number): boolean {
  if (value[index] !== '/') return false;
  if (index === 0) return true;
  return !/[a-z0-9]/i.test(value[index - 1]);
}

function isRelativeUrlStart(value: string, start: number): boolean {
  if (value[start] === '?' || value[start] === '#') return true;
  let index = start;
  while (RELATIVE_PATH_CHAR.test(value[index] ?? '')) index++;
  if (index === start) return false;
  while (value[index] === '/') {
    index++;
    while (RELATIVE_PATH_CHAR.test(value[index] ?? '')) index++;
  }
  return value[index] === '?' || value[index] === '#';
}

function findEmbeddedUrlStart(
  value: string,
  from: number
): { start: number; kind: EmbeddedUrlKind } | null {
  for (let index = from; index < value.length; index++) {
    if (hasSchemePrefix(value, index)) return { start: index, kind: 'absolute' };
    if (isRootRelativeStart(value, index)) return { start: index, kind: 'root' };
    const boundary = index === 0 || RELATIVE_URL_BOUNDARY.test(value[index - 1]);
    if (boundary && isRelativeUrlStart(value, index)) {
      return { start: index, kind: 'relative' };
    }
  }
  return null;
}

function remainderContainsUrl(value: string, from: number): boolean {
  for (let index = from; index < value.length; index++) {
    const char = value[index];
    if (URL_STOP_CHAR.test(char)) return false;
    if (char === '?' || char === '#') return true;
    if (char === '/' && value[index + 1] === '/') return true;
  }
  return false;
}

const AUTHORITY_STOP_CHAR = /[/?#\s"'<>`]/;

function skipAuthority(value: string, index: number): number {
  while (index < value.length && !AUTHORITY_STOP_CHAR.test(value[index])) index++;
  return index;
}

function findEmbeddedUrlEnd(value: string, start: number): number {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let inQueryOrFragment = false;
  let index = start;

  while (index < value.length) {
    const char = value[index];
    if (URL_STOP_CHAR.test(char)) break;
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
      if (!isSchemeSeparator && !inQueryOrFragment && remainderContainsUrl(value, index + 1)) {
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
  }
  return 1;
}

function sanitizeEmbeddedUrls(value: string, from = 0): string {
  let result = value.slice(0, from);
  let cursor = from;

  while (cursor < value.length) {
    const candidate = findEmbeddedUrlStart(value, cursor);
    if (!candidate) break;
    const end = findEmbeddedUrlEnd(value, candidate.start);
    const [rawUrl, suffix] = splitTrailingPunctuation(value.slice(candidate.start, end));
    const nestedStart = findNestedUrlScanStart(rawUrl, candidate.kind);
    const url = nestedStart < rawUrl.length ? sanitizeEmbeddedUrls(rawUrl, nestedStart) : rawUrl;
    const sanitized =
      candidate.kind === 'relative' ? sanitizeRelativeUrl(url) : sanitizeEmbeddedUrl(url);
    result += `${value.slice(cursor, candidate.start)}${sanitized}${suffix}`;
    cursor = end;
  }

  return cursor < value.length ? `${result}${value.slice(cursor)}` : result;
}

function sanitizeTextString(value: string): string {
  return sanitizeEmbeddedUrls(sanitizeAnalyticsText(value));
}

function sanitizeTextValue(value: unknown): unknown {
  return typeof value === 'string' ? sanitizeTextString(value) : value;
}

function isDirectUrlAttributeValue(value: string): boolean {
  if (value.startsWith('/')) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    return !value.includes('://') && !/[()[\]{}|\\]/.test(value);
  }
  return PATH_RELATIVE_URL_PATTERN.test(value);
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

function sanitizeAttributeValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  if (!isDirectUrlAttributeValue(value)) return sanitizeTextString(value);
  return sanitizeTextString(sanitizeDirectUrlValue(value));
}

function sanitizeAttributes(attributes: Properties): Properties {
  let changed = false;
  const sanitized: Properties = { ...attributes };

  for (const [key, attributeValue] of Object.entries(attributes)) {
    if (!key.startsWith('attr__')) continue;
    const value = sanitizeAttributeValue(attributeValue);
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
    if (key.startsWith('attr__') || BARE_ELEMENT_URL_ATTRIBUTE_KEYS.has(key)) {
      const value = sanitizeAttributeValue(elementValue);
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
    return sanitizeAttributeValue(value);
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
