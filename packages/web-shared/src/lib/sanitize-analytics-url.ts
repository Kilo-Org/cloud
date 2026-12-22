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

const URL_IN_TEXT = /(^|[\s"'`=(\[<,;:])((?:[a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>\\]+|\/[^\s"'<>\\]+)/gi;
const TRAILING_URL_PUNCTUATION = /[.,;:!?)\]}]+$/;

function sanitizeUrlTextCandidateCore(candidate: string): string {
  const isProtocolRelative = candidate.startsWith('//');
  const isRootRelative = candidate.startsWith('/') && !isProtocolRelative;

  try {
    const url = new URL(
      candidate,
      typeof window === 'undefined' ? 'https://example.test' : window.origin
    );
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
      sanitizedFragment === rawFragment
    ) {
      return candidate;
    }

    const prefix = isRootRelative
      ? ''
      : isProtocolRelative
        ? `//${url.host}`
        : HTTP_URL.test(candidate)
          ? url.origin
          : `${url.protocol}//${url.host}`;

    return `${prefix}${sanitizedPathname}${sanitizedSearch ? `?${sanitizedSearch}` : ''}${
      sanitizedFragment ? `#${sanitizedFragment}` : ''
    }`;
  } catch {
    return redactCapabilityPaths(candidate);
  }
}

function sanitizeUrlTextCandidate(candidate: string): string {
  const trailing = candidate.match(TRAILING_URL_PUNCTUATION)?.[0] ?? '';
  const core = trailing ? candidate.slice(0, -trailing.length) : candidate;
  const sanitizedCore = sanitizeUrlTextCandidateCore(core);
  return sanitizedCore === core ? candidate : `${sanitizedCore}${trailing}`;
}

export function sanitizeAnalyticsUrlText(value: string): string {
  return redactCapabilityPaths(value).replace(
    URL_IN_TEXT,
    (_match, prefix: string, candidate: string) => `${prefix}${sanitizeUrlTextCandidate(candidate)}`
  );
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
    return value;
  }
}
