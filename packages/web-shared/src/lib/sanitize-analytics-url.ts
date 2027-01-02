import { redactSharePaths } from '@kilocode/app-shared/universal-links';

export const SENSITIVE_QUERY_PARAMS = new Set([
  'actoremail',
  'callbackurl',
  'code',
  'confirm_code',
  'email',
  'fuzzysearch',
  'repofullname',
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

/**
 * A route name in every spelling the router decodes to it: each character literal or
 * percent-encoded, so `/%73hare/` is matched like `/share/`.
 */
function routeName(name: string): string {
  return Array.from(name, char => {
    const hex = char.charCodeAt(0).toString(16);
    const anyCaseHex = hex.replace(/[a-f]/g, digit => `[${digit}${digit.toUpperCase()}]`);
    return `(?:${char}|${ENCODED_PERCENT}${anyCaseHex})`;
  }).join('');
}

const SHARE_PATH_PLACEHOLDERS = {
  shareToken: ':share_token',
  shareId: ':share_id',
} as const;
// The legacy device-auth poll path carries the user code, which returns the
// device token once a person approves it.
const DEVICE_AUTH_CODE_SEGMENT = new RegExp(
  `(${CAPABILITY_SLASH}${routeName('device-auth')}${CAPABILITY_SLASH}${routeName('codes')}${CAPABILITY_SLASH})${CAPABILITY_SEGMENT}`,
  'g'
);
// The invitation link carries the token that joins its holder to an organization.
const INVITE_TOKEN_SEGMENT = new RegExp(
  `(${CAPABILITY_SLASH}${routeName('users')}${CAPABILITY_SLASH}${routeName('accept-invite')}${CAPABILITY_SLASH})${CAPABILITY_SEGMENT}`,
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

export function isSensitivePath(path: string): boolean {
  return SENSITIVE_PATHS.has(normalizePathnameForMatch(path));
}

function redactCapabilityPaths(value: string): string {
  return redactSharePaths(value, SHARE_PATH_PLACEHOLDERS)
    .replace(DEVICE_AUTH_CODE_SEGMENT, '$1:code')
    .replace(INVITE_TOKEN_SEGMENT, '$1:token');
}

export function sanitizeAnalyticsPathname(pathname: string): string {
  return redactCapabilityPaths(pathname);
}

export function sanitizeAnalyticsText(value: string): string {
  return redactCapabilityPaths(value);
}

export function hasSensitiveFragment(fragment: string): boolean {
  if (!fragment.includes('=')) return false;
  for (const [key] of new URLSearchParams(fragment)) {
    if (SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) return true;
  }
  return false;
}

/**
 * A fragment carrying key-value pairs (the UTS confirmation returns its one-time code as
 * `#confirm_code=...`) gets the same sensitive-key policy as a query string. A plain
 * anchor fragment (`#top`) carries no pairs and is kept.
 */
export function sanitizeAnalyticsFragment(fragment: string): string {
  if (!hasSensitiveFragment(fragment)) return fragment;
  const sanitized = new URLSearchParams();
  new URLSearchParams(fragment).forEach((value, key) => {
    if (SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) return;
    sanitized.append(key, value);
  });
  return sanitized.toString();
}

export function hasSensitiveNestedPath(value: string, depth: number): boolean {
  if (depth >= MAX_NESTED_PATH_DEPTH) return true;
  if (redactCapabilityPaths(value) !== value) return true;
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

export function hasSensitiveQuery(searchParams: string, depth: number): boolean {
  for (const [key, value] of new URLSearchParams(searchParams)) {
    const name = key.toLowerCase();
    if (SENSITIVE_QUERY_PARAMS.has(name)) return true;
    if (NESTED_PATH_QUERY_PARAMS.has(name) && hasSensitiveNestedPath(value, depth)) return true;
  }
  return false;
}

/** A path with its own query and fragment sanitized. */
function sanitizeNestedPath(value: string, depth: number): string {
  const fragmentStart = value.indexOf('#');
  const beforeFragment = fragmentStart === -1 ? value : value.slice(0, fragmentStart);
  const fragment =
    fragmentStart === -1 ? '' : sanitizeAnalyticsFragment(value.slice(fragmentStart + 1));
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
  const sanitizedParams = new URLSearchParams();
  new URLSearchParams(searchParams).forEach((value, key) => {
    const name = key.toLowerCase();
    if (SENSITIVE_QUERY_PARAMS.has(name)) return;
    if (NESTED_PATH_QUERY_PARAMS.has(name)) {
      if (depth >= MAX_NESTED_PATH_DEPTH) return;
      sanitizedParams.append(key, sanitizeNestedPath(value, depth + 1));
      return;
    }
    sanitizedParams.append(key, value);
  });
  return sanitizedParams.toString();
}

function sanitizeUrlParts(
  origin: string,
  pathname: string,
  searchParams: string,
  fragment = ''
): string {
  const sanitizedPathname = redactCapabilityPaths(pathname);
  const baseUrl = `${origin}${sanitizedPathname}`;
  const sanitizedSearch =
    isSensitivePath(sanitizedPathname) || !searchParams ? '' : sanitizeSearchParams(searchParams);
  const sanitizedFragment = sanitizeAnalyticsFragment(fragment);
  return `${baseUrl}${sanitizedSearch ? `?${sanitizedSearch}` : ''}${
    sanitizedFragment ? `#${sanitizedFragment}` : ''
  }`;
}

export function sanitizeAnalyticsUrl(
  origin: string,
  pathname: string,
  searchParams: string,
  fragment = ''
): string {
  return sanitizeUrlParts(origin, pathname, searchParams, fragment);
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
      return sanitizeUrlParts(
        url.origin,
        url.pathname,
        url.searchParams.toString(),
        url.hash.slice(1)
      );
    }

    const sanitizedPathname = redactCapabilityPaths(url.pathname);
    const rawSearch = url.searchParams.toString();
    const sanitizedSearch =
      isSensitivePath(sanitizedPathname) || !rawSearch ? '' : sanitizeSearchParams(rawSearch);
    const rawFragment = url.hash.slice(1);
    const sanitizedFragment = sanitizeAnalyticsFragment(rawFragment);
    if (
      sanitizedPathname === url.pathname &&
      sanitizedSearch === rawSearch &&
      sanitizedFragment === rawFragment
    ) {
      return value;
    }

    return `${url.protocol}//${url.host}${sanitizedPathname}${
      sanitizedSearch ? `?${sanitizedSearch}` : ''
    }${sanitizedFragment ? `#${sanitizedFragment}` : ''}`;
  } catch {
    return value;
  }
}
