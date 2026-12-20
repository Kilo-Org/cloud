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
const SESSION_SHARE_SEGMENT = 's/:share_token';
const LEGACY_SHARE_SEGMENT = 'share/:share_id';
const SHARE_PATH_SEGMENT = /(^|\/)(s|share)\/[^/?#\s"']+/g;
// The legacy device-auth poll path carries the user code, which returns the
// device token once a person approves it.
const DEVICE_AUTH_CODE_SEGMENT = /(\/device-auth\/codes\/)[^/?#\s"']+/g;
// The invitation link carries the token that joins its holder to an organization.
const INVITE_TOKEN_SEGMENT = /(\/users\/accept-invite\/)[^/?#\s"']+/g;
const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:/i;
const HTTP_URL = /^https?:\/\//i;

export function isSharedSessionPath(pathname: string): boolean {
  return (
    pathname === '/s' ||
    pathname.startsWith('/s/') ||
    pathname === '/share' ||
    pathname.startsWith('/share/')
  );
}

function redactCapabilityPaths(value: string): string {
  return value
    .replace(
      SHARE_PATH_SEGMENT,
      (_match, prefix: string, route: string) =>
        `${prefix}${route === 's' ? SESSION_SHARE_SEGMENT : LEGACY_SHARE_SEGMENT}`
    )
    .replace(DEVICE_AUTH_CODE_SEGMENT, '$1:code')
    .replace(INVITE_TOKEN_SEGMENT, '$1:token');
}

export function sanitizeAnalyticsPathname(pathname: string): string {
  return redactCapabilityPaths(pathname);
}

const EMBEDDED_ABSOLUTE_URL = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`()\[\]{}]+/gi;
const EMBEDDED_ROOT_RELATIVE_URL = /(^|[\s"'=(\[<,`])(\/(?![\/])[^\s"'<>`()\[\]{}]*)/g;

function sanitizeParsedUrl(value: string, keepRelative: boolean): string {
  try {
    const baseOrigin = typeof window === 'undefined' ? 'https://example.test' : window.origin;
    const url = new URL(value, baseOrigin);
    const rawSearch = url.searchParams.toString();
    const rawFragment = url.hash.slice(1);
    const sanitizedPathname = redactCapabilityPaths(url.pathname);
    const sensitivePath = SENSITIVE_PATHS.has(sanitizedPathname);
    const sanitizedSearch = sensitivePath ? '' : sanitizeSearchParams(rawSearch);
    const sanitizedFragment = sensitivePath ? '' : sanitizeAnalyticsFragment(rawFragment);

    if (
      sanitizedPathname === url.pathname &&
      sanitizedSearch === rawSearch &&
      sanitizedFragment === rawFragment
    ) {
      return value;
    }

    const suffix = `${sanitizedSearch ? `?${sanitizedSearch}` : ''}${
      sanitizedFragment ? `#${sanitizedFragment}` : ''
    }`;
    if (keepRelative && value.startsWith('/')) {
      return `${sanitizedPathname}${suffix}`;
    }
    return `${url.protocol}//${url.host}${sanitizedPathname}${suffix}`;
  } catch {
    return value;
  }
}

export function sanitizeAnalyticsText(value: string): string {
  const sanitized = value
    .replace(EMBEDDED_ABSOLUTE_URL, match => sanitizeParsedUrl(match, false))
    .replace(
      EMBEDDED_ROOT_RELATIVE_URL,
      (_match, prefix: string, url: string) => `${prefix}${sanitizeParsedUrl(url, true)}`
    );
  return redactCapabilityPaths(sanitized);
}

/**
 * A fragment carrying key-value pairs (the UTS confirmation returns its one-time code as
 * `#confirm_code=...`) gets the same sensitive-key policy as a query string. A plain
 * anchor fragment (`#top`) carries no pairs and is kept.
 */
export function sanitizeAnalyticsFragment(fragment: string): string {
  if (!fragment.includes('=')) return fragment;
  const sanitized = new URLSearchParams();
  new URLSearchParams(fragment).forEach((value, key) => {
    if (SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) return;
    sanitized.append(key, value);
  });
  return sanitized.toString();
}

/** A path with its own query and fragment sanitized. */
function sanitizeNestedPath(value: string): string {
  const fragmentStart = value.indexOf('#');
  const beforeFragment = fragmentStart === -1 ? value : value.slice(0, fragmentStart);
  const fragment =
    fragmentStart === -1 ? '' : sanitizeAnalyticsFragment(value.slice(fragmentStart + 1));
  const queryStart = beforeFragment.indexOf('?');
  const path = queryStart === -1 ? beforeFragment : beforeFragment.slice(0, queryStart);
  const query =
    queryStart === -1 ? '' : sanitizeSearchParams(beforeFragment.slice(queryStart + 1), false);
  return `${path}${query ? `?${query}` : ''}${fragment ? `#${fragment}` : ''}`;
}

function sanitizeSearchParams(searchParams: string, sanitizeNested = true): string {
  const sanitizedParams = new URLSearchParams();
  new URLSearchParams(searchParams).forEach((value, key) => {
    const name = key.toLowerCase();
    if (SENSITIVE_QUERY_PARAMS.has(name)) return;
    const nested = sanitizeNested && NESTED_PATH_QUERY_PARAMS.has(name);
    sanitizedParams.append(key, nested ? sanitizeNestedPath(value) : value);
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
  if (SENSITIVE_PATHS.has(sanitizedPathname)) {
    return baseUrl;
  }

  const sanitizedSearch = searchParams ? sanitizeSearchParams(searchParams) : '';
  const sanitizedFragment = fragment ? sanitizeAnalyticsFragment(fragment) : '';
  return `${baseUrl}${sanitizedSearch ? `?${sanitizedSearch}` : ''}${
    sanitizedFragment ? `#${sanitizedFragment}` : ''
  }`;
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
  if (/\s/.test(value)) return sanitizeAnalyticsText(value);

  const isHttp = HTTP_URL.test(value);
  const isRootRelative = value.startsWith('/');
  const isAbsolute = ABSOLUTE_URL.test(value);
  if (!isHttp && !isRootRelative && !isAbsolute) {
    return value;
  }

  try {
    const baseOrigin = typeof window === 'undefined' ? 'http://localhost' : window.origin;
    const url = new URL(value, baseOrigin);
    const rawFragment = url.hash.slice(1);
    if (isHttp || isRootRelative) {
      return sanitizeUrlParts(url.origin, url.pathname, url.searchParams.toString(), rawFragment);
    }

    return sanitizeParsedUrl(value, false);
  } catch {
    return value;
  }
}
