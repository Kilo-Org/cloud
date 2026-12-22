export const SENSITIVE_QUERY_PARAMS = new Set([
  'callbackurl',
  'code',
  'confirm_code',
  'email',
  'state',
  'token',
]);
export const SENSITIVE_PATHS = new Set(['/auth/verify-magic-link']);
/**
 * Query params whose value is itself a path with a query. Sign-in keeps the
 * page a person was going to in `callbackPath`, so a sensitive param of that
 * page rides along inside it.
 */
const NESTED_PATH_QUERY_PARAMS = new Set(['callbackpath']);
const MAX_CAPABILITY_ENCODING_DEPTH = 4;
// A capability separator can be a literal slash or its percent-encoded form
// through a bounded number of encoding layers (`%2F`, `%252F`, and so on).
const ENCODED_PERCENT = String.raw`%(?:25){0,${MAX_CAPABILITY_ENCODING_DEPTH - 1}}`;
const CAPABILITY_SLASH = String.raw`(?:\/|${ENCODED_PERCENT}2[fF])`;
// A token segment stops at a path or query boundary, including its percent-encoded
// forms, so redaction never consumes the following path or query.
const CAPABILITY_BOUNDARY = String.raw`${ENCODED_PERCENT}(?:2[fF]|26|3[fF]|23)`;
const CAPABILITY_SEGMENT = String.raw`(?:(?!${CAPABILITY_BOUNDARY})[^/?#&\s"'])+`;
const SHARE_PATH_SEGMENT = new RegExp(
  `(^|${CAPABILITY_SLASH})(s|share)(${CAPABILITY_SLASH})${CAPABILITY_SEGMENT}`,
  'g'
);
// The legacy device-auth poll path carries the user code, which returns the
// device token once a person approves it.
const DEVICE_AUTH_CODE_SEGMENT = new RegExp(
  `(${CAPABILITY_SLASH}device-auth${CAPABILITY_SLASH}codes${CAPABILITY_SLASH})${CAPABILITY_SEGMENT}`,
  'g'
);
// The invitation link carries the token that joins its holder to an organization.
const INVITE_TOKEN_SEGMENT = new RegExp(
  `(${CAPABILITY_SLASH}users${CAPABILITY_SLASH}accept-invite${CAPABILITY_SLASH})${CAPABILITY_SEGMENT}`,
  'g'
);
const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:/i;
const HTTP_URL = /^https?:\/\//i;
const MAX_NESTED_PATH_DEPTH = 4;

export function isSharedSessionPath(pathname: string): boolean {
  return (
    pathname === '/s' ||
    pathname.startsWith('/s/') ||
    pathname === '/share' ||
    pathname.startsWith('/share/')
  );
}

function normalizePathnameForMatch(path: string): string {
  try {
    const pathname = new URL(path, 'https://example.test').pathname;
    try {
      return decodeURIComponent(pathname);
    } catch {
      return pathname;
    }
  } catch {
    return path;
  }
}

function isSensitivePath(path: string): boolean {
  return SENSITIVE_PATHS.has(normalizePathnameForMatch(path));
}

function redactCapabilityPaths(value: string): string {
  return value
    .replace(
      SHARE_PATH_SEGMENT,
      (_match, prefix: string, route: string, slash: string) =>
        `${prefix}${route}${slash}${route === 's' ? ':share_token' : ':share_id'}`
    )
    .replace(DEVICE_AUTH_CODE_SEGMENT, '$1:code')
    .replace(INVITE_TOKEN_SEGMENT, '$1:token');
}

export function sanitizeAnalyticsPathname(pathname: string): string {
  return redactCapabilityPaths(pathname);
}

export function sanitizeAnalyticsText(value: string): string {
  return redactCapabilityPaths(value);
}

const URL_CHAR_SOURCE = String.raw`[^\s"'\x60<>\\,;\P{ASCII}]`;
const URL_SEPARATOR_SOURCE = String.raw`[,;\P{ASCII}]`;
// Separators and non-ASCII text inside a query or fragment stay in the match
// when they are followed by more of the same reference, but end the reference
// when they start a new absolute reference or query/fragment (possibly after
// opening punctuation).
const URL_REFERENCE_START_SOURCE = String.raw`(?:[a-zA-Z][a-zA-Z0-9+.-]*://|\?|#)`;
const URL_PREFIX_PUNCTUATION_SOURCE = String.raw`[^\sA-Za-z0-9_]*`;
const URL_CHARS_SOURCE = `(?:${URL_CHAR_SOURCE}|${URL_SEPARATOR_SOURCE}+(?=(?!${URL_PREFIX_PUNCTUATION_SOURCE}(?:${URL_REFERENCE_START_SOURCE}))${URL_CHAR_SOURCE}))`;
const URL_IN_TEXT = new RegExp(
  `(?<![A-Za-z0-9_])(?:(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?//${URL_CHARS_SOURCE}+|/${URL_CHARS_SOURCE}+)|\\?(?=${URL_CHARS_SOURCE}*=)${URL_CHARS_SOURCE}+|#(?:/${URL_CHARS_SOURCE}*|${URL_CHARS_SOURCE}*?=${URL_CHARS_SOURCE}*)`,
  'gu'
);
const URL_IN_TEXT_TEST = new RegExp(URL_IN_TEXT.source, 'u');
const TRAILING_URL_PUNCTUATION = /[.,;:!?)\]}]+$/;

function sanitizeEmbeddedQueryParams(value: string): string {
  if (!value.includes('&')) return value;
  const [head, ...segments] = value.split('&');
  const kept = segments.filter(segment => {
    const rawKey = segment.split('=', 1)[0];
    let key = rawKey;
    try {
      key = decodeURIComponent(rawKey);
    } catch {
      // Keep the raw key when percent-decoding fails.
    }
    return !SENSITIVE_QUERY_PARAMS.has(key.toLowerCase());
  });
  return [head, ...kept].join('&');
}

function extractFallbackPathname(value: string): string {
  if (value.startsWith('//')) {
    const pathStart = value.indexOf('/', 2);
    return pathStart === -1 ? '/' : value.slice(pathStart);
  }
  if (value.startsWith('/')) return value;
  const schemeEnd = value.indexOf('://');
  if (schemeEnd === -1) return value;
  const pathStart = value.indexOf('/', schemeEnd + 3);
  return pathStart === -1 ? '/' : value.slice(pathStart);
}

function sanitizeMalformedUrlCandidate(candidate: string, depth = 0): string {
  const fragmentStart = candidate.indexOf('#');
  const rawFragment = fragmentStart === -1 ? null : candidate.slice(fragmentStart + 1);
  const beforeFragment = fragmentStart === -1 ? candidate : candidate.slice(0, fragmentStart);
  const queryStart = beforeFragment.indexOf('?');
  const rawQuery = queryStart === -1 ? null : beforeFragment.slice(queryStart + 1);
  const rawBase = queryStart === -1 ? beforeFragment : beforeFragment.slice(0, queryStart);

  const sanitizedBase = sanitizeEmbeddedQueryParams(redactCapabilityPaths(rawBase));
  const sanitizedPathname = redactCapabilityPaths(
    sanitizeEmbeddedQueryParams(extractFallbackPathname(rawBase))
  );
  const sanitizedQuery =
    rawQuery === null || isSensitivePath(sanitizedPathname)
      ? ''
      : sanitizeSearchParams(rawQuery, depth);
  const sanitizedFragment =
    rawFragment === null ? '' : sanitizeAnalyticsFragment(rawFragment, depth);

  return `${sanitizedBase}${sanitizedQuery ? `?${sanitizedQuery}` : ''}${
    sanitizedFragment ? `#${sanitizedFragment}` : ''
  }`;
}

function sanitizeUrlTextCandidateCore(candidate: string, depth = 0): string {
  const isProtocolRelative = candidate.startsWith('//');
  const isRootRelative = candidate.startsWith('/') && !isProtocolRelative;
  const isQueryRelative = candidate.startsWith('?');
  const isFragmentRelative = candidate.startsWith('#');

  try {
    const url = new URL(
      candidate,
      typeof window === 'undefined' ? 'https://example.test' : window.origin
    );
    const sanitizedHost = sanitizeEmbeddedQueryParams(url.host);
    const sanitizedPathname = redactCapabilityPaths(sanitizeEmbeddedQueryParams(url.pathname));
    const rawSearch = url.searchParams.toString();
    const sanitizedSearch = isSensitivePath(sanitizedPathname)
      ? ''
      : sanitizeSearchParams(rawSearch, depth);
    const rawFragment = url.hash.slice(1);
    const sanitizedFragment = sanitizeAnalyticsFragment(rawFragment, depth);

    if (
      sanitizedHost === url.host &&
      sanitizedPathname === url.pathname &&
      sanitizedSearch === rawSearch &&
      sanitizedFragment === rawFragment
    ) {
      return candidate;
    }

    if (isFragmentRelative) {
      return sanitizedFragment ? `#${sanitizedFragment}` : '';
    }
    if (isQueryRelative) {
      return `${sanitizedSearch ? `?${sanitizedSearch}` : ''}${
        sanitizedFragment ? `#${sanitizedFragment}` : ''
      }`;
    }

    const prefix = isRootRelative
      ? ''
      : isProtocolRelative
        ? `//${sanitizedHost}`
        : HTTP_URL.test(candidate) && sanitizedHost === url.host
          ? url.origin
          : `${url.protocol}//${sanitizedHost}`;

    return `${prefix}${sanitizedPathname}${sanitizedSearch ? `?${sanitizedSearch}` : ''}${
      sanitizedFragment ? `#${sanitizedFragment}` : ''
    }`;
  } catch {
    return sanitizeMalformedUrlCandidate(candidate, depth);
  }
}

function sanitizeUrlTextCandidate(candidate: string, depth = 0): string {
  const trailing = candidate.match(TRAILING_URL_PUNCTUATION)?.[0] ?? '';
  const core = trailing ? candidate.slice(0, -trailing.length) : candidate;
  const sanitizedCore = sanitizeUrlTextCandidateCore(core, depth);
  return sanitizedCore === core ? candidate : `${sanitizedCore}${trailing}`;
}

function sanitizeAnalyticsUrlTextWithDepth(value: string, depth: number): string {
  return redactCapabilityPaths(value).replace(URL_IN_TEXT, candidate =>
    sanitizeUrlTextCandidate(candidate, depth)
  );
}

export function sanitizeAnalyticsUrlText(value: string): string {
  return sanitizeAnalyticsUrlTextWithDepth(value, 0);
}

/**
 * A fragment carrying key-value pairs (the UTS confirmation returns its one-time code as
 * `#confirm_code=...`) gets the same sensitive-key policy as a query string. A plain
 * anchor fragment (`#top`) carries no pairs and is kept.
 */
export function sanitizeAnalyticsFragment(fragment: string, depth = 0): string {
  const queryStart = fragment.indexOf('?');
  const route = queryStart === -1 ? '' : fragment.slice(0, queryStart);
  if (
    fragment.startsWith('/') ||
    fragment.startsWith('!/') ||
    (route !== '' && !route.includes('='))
  ) {
    const sanitizedRoute = redactCapabilityPaths(
      queryStart === -1 ? fragment : fragment.slice(0, queryStart)
    );
    if (queryStart === -1 || isSensitivePath(sanitizedRoute)) return sanitizedRoute;
    const sanitizedQuery = sanitizeSearchParams(fragment.slice(queryStart + 1), depth);
    return `${sanitizedRoute}${sanitizedQuery ? `?${sanitizedQuery}` : ''}`;
  }
  if (!fragment.includes('=')) return fragment;
  if (/^[A-Za-z0-9_.%+-]+=/.test(fragment)) return sanitizeSearchParams(fragment, depth);
  const separator = fragment.indexOf('&');
  if (separator === -1) return fragment;
  const anchor = fragment.slice(0, separator);
  const sanitizedParams = sanitizeSearchParams(fragment.slice(separator + 1), depth);
  return sanitizedParams ? `${anchor}&${sanitizedParams}` : anchor;
}

/** A path with its own query and fragment sanitized. */
function sanitizeNestedPath(value: string, depth: number): string {
  const fragmentStart = value.indexOf('#');
  const beforeFragment = fragmentStart === -1 ? value : value.slice(0, fragmentStart);
  const fragment =
    fragmentStart === -1 ? '' : sanitizeAnalyticsFragment(value.slice(fragmentStart + 1), depth);
  const queryStart = beforeFragment.indexOf('?');
  const path = redactCapabilityPaths(
    queryStart === -1 ? beforeFragment : beforeFragment.slice(0, queryStart)
  );
  const query =
    queryStart === -1 || isSensitivePath(path)
      ? ''
      : sanitizeSearchParams(beforeFragment.slice(queryStart + 1), depth);
  return `${path}${query ? `?${query}` : ''}${fragment ? `#${fragment}` : ''}`;
}

function sanitizeSearchParams(searchParams: string, depth = 0): string {
  let changed = false;
  const sanitizedParams = new URLSearchParams();
  new URLSearchParams(searchParams).forEach((value, key) => {
    const name = key.toLowerCase();
    if (SENSITIVE_QUERY_PARAMS.has(name)) {
      changed = true;
      return;
    }
    if (NESTED_PATH_QUERY_PARAMS.has(name)) {
      if (depth >= MAX_NESTED_PATH_DEPTH) {
        changed = true;
        return;
      }
      const sanitizedValue = sanitizeNestedPath(value, depth + 1);
      if (sanitizedValue !== value) changed = true;
      sanitizedParams.append(key, sanitizedValue);
      return;
    }
    if (depth >= MAX_NESTED_PATH_DEPTH) {
      if (URL_IN_TEXT_TEST.test(value)) {
        changed = true;
        return;
      }
      sanitizedParams.append(key, value);
      return;
    }
    const sanitizedValue = sanitizeAnalyticsUrlTextWithDepth(value, depth + 1);
    if (sanitizedValue !== value) changed = true;
    sanitizedParams.append(key, sanitizedValue);
  });
  return changed ? sanitizedParams.toString() : searchParams;
}

function sanitizeUrlParts(origin: string, pathname: string, searchParams: string): string {
  const sanitizedPathname = redactCapabilityPaths(pathname);
  const baseUrl = `${origin}${sanitizedPathname}`;
  if (isSensitivePath(sanitizedPathname) || !searchParams) {
    return baseUrl;
  }

  const sanitizedSearch = sanitizeSearchParams(searchParams);
  return sanitizedSearch ? `${baseUrl}?${sanitizedSearch}` : baseUrl;
}

export function sanitizeAnalyticsUrl(
  origin: string,
  pathname: string,
  searchParams: string
): string {
  return sanitizeUrlParts(origin, pathname, searchParams);
}

export function sanitizeAnalyticsUrlValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;

  const isHttp = HTTP_URL.test(value);
  const isRootRelative = value.startsWith('/');
  const isAbsolute = ABSOLUTE_URL.test(value);
  if (!isHttp && !isRootRelative && !isAbsolute) {
    return value;
  }

  try {
    const baseOrigin = typeof window === 'undefined' ? 'http://localhost' : window.origin;
    const url = new URL(value, baseOrigin);
    if (isHttp || isRootRelative) {
      return sanitizeUrlParts(url.origin, url.pathname, url.searchParams.toString());
    }

    const sanitizedPathname = redactCapabilityPaths(url.pathname);
    const sanitizedSearch = sanitizeSearchParams(url.searchParams.toString());
    const rawFragment = url.hash.slice(1);
    const sanitizedFragment = sanitizeAnalyticsFragment(rawFragment);
    if (
      sanitizedPathname === url.pathname &&
      sanitizedSearch === url.searchParams.toString() &&
      sanitizedFragment === rawFragment
    ) {
      return value;
    }

    return `${url.protocol}//${url.host}${sanitizedPathname}${
      sanitizedSearch ? `?${sanitizedSearch}` : ''
    }${sanitizedFragment ? `#${sanitizedFragment}` : ''}`;
  } catch {
    return sanitizeMalformedUrlCandidate(value);
  }
}
