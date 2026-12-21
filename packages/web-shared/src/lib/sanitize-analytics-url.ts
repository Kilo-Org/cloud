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
      (_match, prefix: string, route: string) =>
        `${prefix}${route === 's' ? SESSION_SHARE_SEGMENT : LEGACY_SHARE_SEGMENT}`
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

const EMBEDDED_URL_BASE = 'https://example.test';

// Matches absolute (`scheme://`), protocol-relative (`//`), and root-relative
// (`/`) URL tokens embedded in free text. A left boundary prevents matching
// slashes inside words or relative paths (for example `yes/no` or `foo/../bar`),
// so the scheme scan runs only at token starts. A comma splits adjacent URLs
// unless it is part of the current URL. The body class consumes each character
// once, so the scan stays linear.
const EMBEDDED_URL_PATTERN =
  /(?<![\w./+-])(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|\/)(?:[^\s"'<>`,]|,(?!(?:[a-z][a-z0-9+.-]{0,31}:\/\/|\/\/|\/)))+/gi;
const TRAILING_URL_PUNCTUATION = /[.,;:!?)\]}]+$/;

function sanitizeEmbeddedUrlToken(raw: string): string {
  const isRootRelative = raw.startsWith('/') && !raw.startsWith('//');
  const isProtocolRelative = raw.startsWith('//');

  try {
    const url = new URL(raw, EMBEDDED_URL_BASE);
    const sanitizedPathname = redactCapabilityPaths(url.pathname);
    const rawSearch = url.searchParams.toString();
    const sanitizedSearch = isSensitivePath(sanitizedPathname)
      ? ''
      : sanitizeSearchParams(rawSearch);
    const rawFragment = url.hash.slice(1);
    const sanitizedFragment = sanitizeAnalyticsFragment(rawFragment);
    if (
      sanitizedPathname === url.pathname &&
      sanitizedSearch === rawSearch &&
      sanitizedFragment === rawFragment &&
      url.username === '' &&
      url.password === ''
    ) {
      return raw;
    }
    const suffix = `${sanitizedSearch ? `?${sanitizedSearch}` : ''}${
      sanitizedFragment ? `#${sanitizedFragment}` : ''
    }`;

    if (isRootRelative) return `${sanitizedPathname}${suffix}`;
    if (isProtocolRelative) return `//${url.host}${sanitizedPathname}${suffix}`;
    return `${url.protocol}//${url.host}${sanitizedPathname}${suffix}`;
  } catch {
    return raw;
  }
}

function sanitizeEmbeddedUrl(raw: string): string {
  const trailing = TRAILING_URL_PUNCTUATION.exec(raw)?.[0] ?? '';
  const token = trailing ? raw.slice(0, -trailing.length) : raw;
  return `${sanitizeEmbeddedUrlToken(token)}${trailing}`;
}

/**
 * Sanitizes URLs embedded in free text (event element chains, element text,
 * attributes) as well as bare capability paths. Unlike `sanitizeAnalyticsText`,
 * this also strips sensitive query and fragment values and queries on
 * sensitive paths while preserving the surrounding text.
 */
export function sanitizeAnalyticsUrlsInText(value: string): string {
  const sanitized = value.replace(EMBEDDED_URL_PATTERN, sanitizeEmbeddedUrl);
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
    sanitized.append(redactCapabilityPaths(key), redactCapabilityPaths(value));
  });
  return sanitized.toString();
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
    const sanitizedKey = redactCapabilityPaths(key);
    if (NESTED_PATH_QUERY_PARAMS.has(name)) {
      if (depth >= MAX_NESTED_PATH_DEPTH) return;
      sanitizedParams.append(sanitizedKey, sanitizeNestedPath(value, depth + 1));
      return;
    }
    sanitizedParams.append(sanitizedKey, redactCapabilityPaths(value));
  });
  return sanitizedParams.toString();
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
    const rawSearch = url.searchParams.toString();
    const sanitizedSearch = isSensitivePath(sanitizedPathname)
      ? ''
      : sanitizeSearchParams(rawSearch);
    const rawFragment = url.hash.slice(1);
    const sanitizedFragment = sanitizeAnalyticsFragment(rawFragment);
    if (
      sanitizedPathname === url.pathname &&
      sanitizedSearch === url.searchParams.toString() &&
      sanitizedFragment === rawFragment &&
      url.username === '' &&
      url.password === ''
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
