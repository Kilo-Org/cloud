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

const ELEMENT_URL_ATTRIBUTE_KEYS = new Set(['attr__href', 'attr__src', 'attr__action']);

const INITIAL_PERSON_INFO_URL_KEYS = new Set(['r', 'u']);

// Embedded absolute, custom-scheme, and root-relative URLs in text fields.
const EMBEDDED_URL_PATTERN =
  /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`{}|\\^]+|(^|[^a-z0-9])(\/[^\s"'<>`{}|\\^]+)/gi;
const TRAILING_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?']);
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

function sanitizeEmbeddedUrls(value: string): string {
  return value.replace(
    EMBEDDED_URL_PATTERN,
    (match, prefix: string | undefined, rootRelative: string | undefined) => {
      const raw = rootRelative ?? match;
      const [url, suffix] = splitTrailingPunctuation(raw);
      const sanitized = sanitizeEmbeddedUrl(url);
      return rootRelative !== undefined
        ? `${prefix ?? ''}${sanitized}${suffix}`
        : `${sanitized}${suffix}`;
    }
  );
}

function sanitizeTextValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return sanitizeEmbeddedUrls(sanitizeAnalyticsText(value));
}

function sanitizeAttributes(attributes: Properties): Properties {
  let changed = false;
  const sanitized: Properties = { ...attributes };

  for (const key of ELEMENT_URL_ATTRIBUTE_KEYS) {
    if (!(key in attributes)) continue;
    const value = sanitizeAnalyticsUrlValue(attributes[key]);
    if (value !== attributes[key]) {
      sanitized[key] = value;
      changed = true;
    }
  }

  return changed ? sanitized : attributes;
}

function sanitizeElement(element: unknown): unknown {
  if (!isRecord(element)) return element;

  const attributes = isRecord(element.attributes)
    ? sanitizeAttributes(element.attributes)
    : element.attributes;

  let changed = attributes !== element.attributes;
  const sanitized: Properties = { ...element, attributes };

  for (const key of ELEMENT_URL_ATTRIBUTE_KEYS) {
    if (!(key in element)) continue;
    const value = sanitizeAnalyticsUrlValue(element[key]);
    if (value !== element[key]) {
      sanitized[key] = value;
      changed = true;
    }
  }

  for (const key of TEXT_PROPERTY_KEYS) {
    if (!(key in element)) continue;
    const value = sanitizeTextValue(element[key]);
    if (value !== element[key]) {
      sanitized[key] = value;
      changed = true;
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
  if (URL_PROPERTY_KEYS.has(key) || key.startsWith('attr__')) {
    return sanitizeAnalyticsUrlValue(value);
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
