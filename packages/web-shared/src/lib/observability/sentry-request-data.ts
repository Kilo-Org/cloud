// Request-data policy shared by the Node.js and edge Sentry initializers.
// Keep this module usable from an edge runtime: it imports no SDK runtime
// values and no Node builtins, so the SDK import below stays type-only.

import type { Event } from '@sentry/nextjs';
import {
  SENSITIVE_PATHS,
  SENSITIVE_QUERY_PARAMS,
  sanitizeAnalyticsPathname,
} from '@kilocode/web-shared/lib/sanitize-analytics-url';
import { FILTERED_VALUE } from '@kilocode/web-shared/lib/observability/sentry-secret-patterns';

// Query keys covered by the shared URL policy, plus the handoff key that only
// this request carries. The rest of the request is kept.
const EXTRA_REDACTED_QUERY_KEYS = new Set(['installstate']);

function isPercentEscape(input: string, index: number): boolean {
  if (input[index] !== '%' || index + 2 >= input.length) {
    return false;
  }
  const high = input.charCodeAt(index + 1);
  const low = input.charCodeAt(index + 2);
  return (
    ((high >= 48 && high <= 57) || (high >= 65 && high <= 70) || (high >= 97 && high <= 102)) &&
    ((low >= 48 && low <= 57) || (low >= 65 && low <= 70) || (low >= 97 && low <= 102))
  );
}

function decodePercentRun(run: string): string {
  let decoded = '';
  let index = 0;
  while (index < run.length) {
    let consumed = false;
    for (let bytes = 1; bytes <= 4 && index + bytes * 3 <= run.length; bytes++) {
      try {
        decoded += decodeURIComponent(run.slice(index, index + bytes * 3));
        index += bytes * 3;
        consumed = true;
        break;
      } catch {
        // Try a longer UTF-8 sequence before leaving this byte in its raw form.
      }
    }
    if (!consumed) {
      decoded += run.slice(index, index + 3);
      index += 3;
    }
  }
  return decoded;
}

// Decode a raw query component the way URLSearchParams would, so
// percent-encoded forms are compared against their decoded value. Valid escapes
// are decoded even when another escape in the value is malformed.
function decodeQueryComponent(raw: string): string {
  const input = raw.replace(/\+/g, ' ');
  let decoded = '';
  let index = 0;
  while (index < input.length) {
    if (!isPercentEscape(input, index)) {
      decoded += input[index];
      index++;
      continue;
    }
    let end = index;
    while (isPercentEscape(input, end)) {
      end += 3;
    }
    decoded += decodePercentRun(input.slice(index, end));
    index = end;
  }
  return decoded;
}

// A value that holds its own query, such as `callbackPath=/pages-auth?state=...`,
// carries the parameters of another URL. Their names are unknown here, so the
// whole value is dropped rather than parsed against the key deny list.
const NESTED_QUERY_VALUE = /[?&=]/;

// A path-shaped value can carry a capability token, in a literal or a
// percent-encoded path, so it is dropped as well.
const CAPABILITY_PATH_VALUE =
  /(?:^|\/)(?:s|share|users\/accept-invite|device-auth\/codes)\/[^/?#&\s"']+/;

// A nested URL can be percent-encoded more than once. Decode a bounded number of
// times so every encoded form is matched without accepting arbitrary input depth.
const MAX_QUERY_VALUE_DECODE_DEPTH = 4;

function decodeQueryValue(raw: string): string {
  let decoded = raw;
  for (let depth = 0; depth < MAX_QUERY_VALUE_DECODE_DEPTH; depth++) {
    const next = decodeQueryComponent(decoded);
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

// One predicate for every query form: URL, string, array, and object. Keys are
// matched after URL-decoding and case-folding.
function isRedactedQueryParam(rawKey: string, rawValue: string): boolean {
  const key = decodeQueryComponent(rawKey).toLowerCase();
  const value = decodeQueryValue(rawValue);
  return (
    SENSITIVE_QUERY_PARAMS.has(key) ||
    EXTRA_REDACTED_QUERY_KEYS.has(key) ||
    NESTED_QUERY_VALUE.test(value) ||
    CAPABILITY_PATH_VALUE.test(value)
  );
}

type SentryRequest = NonNullable<Event['request']>;
type SentryQueryString = NonNullable<SentryRequest['query_string']>;
type SentryHeaders = NonNullable<SentryRequest['headers']>;

// The proxy forwards the request pathname in this header, so its value follows
// the same policy as the URL. The forwarded query (`x-search`) is not allowed:
// the URL and query string already carry it after the query policy.
const PATHNAME_HEADER = 'x-pathname';
const REFERER_HEADER = 'referer';

// The SDK collection policy and beforeSend share these allowed request header names.
export const SENTRY_REQUEST_HEADER_ALLOWLIST: readonly string[] = [
  'accept',
  'accept-encoding',
  'accept-language',
  'content-type',
  'content-length',
  'host',
  'user-agent',
  REFERER_HEADER,
  'origin',
  PATHNAME_HEADER,
  'x-vercel-id',
  'x-request-id',
  'x-matched-path',
  'x-forwarded-host',
  'x-forwarded-proto',
  'traceparent',
];

const ALLOWED_HEADERS = new Set(SENTRY_REQUEST_HEADER_ALLOWLIST);

function sanitizeStringQuery(queryString: string): string {
  return queryString
    .split('&')
    .filter(part => {
      const separator = part.indexOf('=');
      return separator === -1
        ? !isRedactedQueryParam(part, '')
        : !isRedactedQueryParam(part.slice(0, separator), part.slice(separator + 1));
    })
    .join('&');
}

/**
 * A fragment carrying key-value pairs (`#confirm_code=...`, where the UTS confirmation
 * returns its one-time code) gets the query policy; a plain anchor (`#done`) is kept.
 */
function sanitizeFragment(fragment: string): string {
  if (!fragment.startsWith('#')) return fragment;
  const raw = fragment.slice(1);
  if (!raw.includes('=')) return fragment;
  const sanitized = sanitizeStringQuery(raw);
  return sanitized.length > 0 ? `#${sanitized}` : '';
}

function sanitizeRelativeRequestUrl(url: string): string {
  const hashIndex = url.indexOf('#');
  const fragment = hashIndex === -1 ? '' : sanitizeFragment(url.slice(hashIndex));
  const pathAndQuery = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const queryIndex = pathAndQuery.indexOf('?');
  const path = sanitizeAnalyticsPathname(
    queryIndex === -1 ? pathAndQuery : pathAndQuery.slice(0, queryIndex)
  );
  if (queryIndex === -1 || SENSITIVE_PATHS.has(path)) {
    return `${path}${fragment}`;
  }
  const sanitizedQuery = sanitizeStringQuery(pathAndQuery.slice(queryIndex + 1));
  return sanitizedQuery.length > 0 ? `${path}?${sanitizedQuery}${fragment}` : `${path}${fragment}`;
}

function sanitizeRequestUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.pathname = sanitizeAnalyticsPathname(parsed.pathname);
    parsed.hash = sanitizeFragment(parsed.hash);
    if (SENSITIVE_PATHS.has(parsed.pathname)) {
      parsed.search = '';
      return parsed.toString();
    }
    for (const [key, value] of Array.from(parsed.searchParams)) {
      if (isRedactedQueryParam(key, value)) {
        parsed.searchParams.delete(key);
      }
    }
    return parsed.toString();
  } catch {
    return sanitizeRelativeRequestUrl(url);
  }
}

function sanitizeHeaders(headers: SentryHeaders): void {
  for (const name of Object.keys(headers)) {
    const lowerName = name.toLowerCase();
    if (!ALLOWED_HEADERS.has(lowerName)) {
      headers[name] = FILTERED_VALUE;
    } else if (lowerName === REFERER_HEADER) {
      headers[name] = sanitizeRequestUrl(headers[name]);
    } else if (lowerName === PATHNAME_HEADER) {
      headers[name] = sanitizeAnalyticsPathname(headers[name]);
    }
  }
}

function requestPathname(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    const hashIndex = url.indexOf('#');
    const withoutFragment = hashIndex === -1 ? url : url.slice(0, hashIndex);
    const queryIndex = withoutFragment.indexOf('?');
    return queryIndex === -1 ? withoutFragment : withoutFragment.slice(0, queryIndex);
  }
}

function emptyQueryString(queryString: SentryQueryString): SentryQueryString {
  if (typeof queryString === 'string') {
    return '';
  }
  if (Array.isArray(queryString)) {
    return [];
  }
  return {};
}

function sanitizeQueryString(queryString: SentryQueryString): SentryQueryString {
  if (typeof queryString === 'string') {
    return sanitizeStringQuery(queryString);
  }
  if (Array.isArray(queryString)) {
    return queryString.filter(([key, value]) => !isRedactedQueryParam(key, value));
  }
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(queryString)) {
    if (!isRedactedQueryParam(key, value)) {
      kept[key] = value;
    }
  }
  return kept;
}

// captureRequestError from @sentry/nextjs puts the request path, with its query,
// into this context. It is the only context field the SDK fills from the URL.
function sanitizeNextjsContext(event: Event): void {
  const nextjs = event.contexts?.nextjs;
  if (nextjs && typeof nextjs.request_path === 'string') {
    nextjs.request_path = sanitizeRequestUrl(nextjs.request_path);
  }
}

export function sanitizeSentryRequestData(event: Event): Event {
  sanitizeNextjsContext(event);
  const request = event.request;
  if (!request) {
    return event;
  }
  const sensitivePath =
    typeof request.url === 'string' && SENSITIVE_PATHS.has(requestPathname(request.url));
  if (typeof request.url === 'string') {
    request.url = sanitizeRequestUrl(request.url);
  }
  if (request.query_string !== undefined) {
    request.query_string = sensitivePath
      ? emptyQueryString(request.query_string)
      : sanitizeQueryString(request.query_string);
  }
  if (request.headers) {
    sanitizeHeaders(request.headers);
  }
  delete request.cookies;
  delete request.data;
  return event;
}
