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

const SHARE_PATH_SEGMENT = new RegExp(
  `(^|${CAPABILITY_SLASH})(?:(${routeName('s')})|(${routeName('share')}))(${CAPABILITY_SLASH})${CAPABILITY_SEGMENT}`,
  'g'
);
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

function isSensitivePath(path: string): boolean {
  return SENSITIVE_PATHS.has(normalizePathnameForMatch(path));
}

function redactCapabilityPaths(value: string): string {
  return value
    .replace(
      SHARE_PATH_SEGMENT,
      (
        _match,
        prefix: string,
        current: string | undefined,
        legacy: string | undefined,
        slash: string
      ) =>
        current === undefined
          ? `${prefix}${legacy}${slash}:share_id`
          : `${prefix}${current}${slash}:share_token`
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

/**
 * A fragment carrying key-value pairs (the UTS confirmation returns its one-time code as
 * `#confirm_code=...`) gets the same sensitive-key policy as a query string. A plain
 * anchor fragment (`#top`) carries no pairs and is kept.
 */
export function sanitizeAnalyticsFragment(fragment: string): string {
  if (!fragment.includes('=')) return fragment;
  const sanitized = new URLSearchParams();
  let removedSensitive = false;
  new URLSearchParams(fragment).forEach((value, key) => {
    if (SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) {
      removedSensitive = true;
      return;
    }
    sanitized.append(key, value);
  });
  return removedSensitive ? sanitized.toString() : fragment;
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
