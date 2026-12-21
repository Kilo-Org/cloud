export const SENSITIVE_QUERY_PARAMS = new Set([
  'callbackurl',
  'code',
  'confirm_code',
  'email',
  'state',
  'token',
]);
export const SENSITIVE_PATHS = new Set(['/auth/verify-magic-link']);
const SENSITIVE_PARAM_WORDS = new Set([
  'apikey',
  'auth',
  'authorization',
  'bearer',
  'cookie',
  'cookies',
  'credential',
  'credentials',
  'jwt',
  'otp',
  'passphrase',
  'passwd',
  'password',
  'pem',
  'pepper',
  'pin',
  'secret',
  'session',
  'token',
]);
const SENSITIVE_PARAM_PAIRS = new Set([
  'access key',
  'api key',
  'auth header',
  'authorization header',
  'cookie header',
  'device code',
  'encryption key',
  'private key',
  'secret key',
  'signing key',
  'user code',
]);

function isSensitiveParamName(name: string): boolean {
  if (SENSITIVE_QUERY_PARAMS.has(name.toLowerCase())) return true;
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(word => word.length > 0);
  const last = words.at(-1);
  if (last === undefined) return false;
  return SENSITIVE_PARAM_WORDS.has(last) || SENSITIVE_PARAM_PAIRS.has(words.slice(-2).join(' '));
}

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

const EMBEDDED_ABSOLUTE_URL =
  /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`()[\]{}]+(?: [^\s"'<>`()[\]{}]*[&=][^\s"'<>`()[\]{}]*)*/gi;
const EMBEDDED_PROTOCOL_RELATIVE_URL =
  /(^|[\s"'=([<,`])(\/\/[^\s"'<>`()[\]{}]+(?: [^\s"'<>`()[\]{}]*[&=][^\s"'<>`()[\]{}]*)*)/g;
const EMBEDDED_ROOT_RELATIVE_URL =
  /(^|[\s"'=([<,`])(\/(?![/])[^\s"'<>`()[\]{}]*(?: [^\s"'<>`()[\]{}]*[&=][^\s"'<>`()[\]{}]*)*)/g;
const ANOTHER_URL_START = /[\s"'([<,`](?:[a-z][a-z0-9+.-]*:\/\/|\/)/i;

function startsAnotherUrl(value: string): boolean {
  const whitespaceIndex = value.search(/\s/);
  return whitespaceIndex !== -1 && ANOTHER_URL_START.test(value.slice(whitespaceIndex));
}

function extractRawPath(value: string): string | null {
  if (value.startsWith('/')) {
    if (value.startsWith('//')) {
      const match = /^\/\/[^/?#]*(\/[^?#]*)?/.exec(value);
      return match ? (match[1] ?? '/') : null;
    }
    const end = value.search(/[?#]/);
    return end === -1 ? value : value.slice(0, end);
  }
  const withAuthority = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*(\/[^?#]*)?/i.exec(value);
  if (withAuthority) return withAuthority[1] ?? '/';
  const withoutAuthority = /^[a-z][a-z0-9+.-]*:([^?#]*)/i.exec(value);
  return withoutAuthority ? withoutAuthority[1] : null;
}

function extractRawFragment(value: string): string {
  const fragmentStart = value.indexOf('#');
  return fragmentStart === -1 ? '' : value.slice(fragmentStart + 1);
}

function sanitizeParsedUrl(value: string, keepRelative: boolean): string {
  try {
    const baseOrigin = typeof window === 'undefined' ? 'https://example.test' : window.origin;
    const url = new URL(value, baseOrigin);
    const rawPath = extractRawPath(value) ?? url.pathname;
    const rawSearch = url.searchParams.toString();
    const rawFragment = extractRawFragment(value);
    const sanitizedPathname = redactCapabilityPaths(rawPath);
    const sensitivePath =
      SENSITIVE_PATHS.has(url.pathname) || SENSITIVE_PATHS.has(sanitizedPathname);
    const sanitizedSearch = sensitivePath ? '' : sanitizeSearchParams(rawSearch);
    const sanitizedFragment = sensitivePath ? '' : sanitizeAnalyticsFragment(rawFragment);

    if (
      sanitizedPathname === rawPath &&
      sanitizedSearch === rawSearch &&
      sanitizedFragment === rawFragment
    ) {
      return value;
    }

    const suffix = `${sanitizedSearch ? `?${sanitizedSearch}` : ''}${
      sanitizedFragment ? `#${sanitizedFragment}` : ''
    }`;
    if (keepRelative && value.startsWith('/')) {
      if (value.startsWith('//')) {
        return `//${url.host}${sanitizedPathname}${suffix}`;
      }
      return `${sanitizedPathname}${suffix}`;
    }
    return `${url.protocol}//${url.host}${sanitizedPathname}${suffix}`;
  } catch {
    return value;
  }
}

export function sanitizeAnalyticsText(value: string): string {
  if (
    /\s/.test(value) &&
    (HTTP_URL.test(value) || ABSOLUTE_URL.test(value) || value.startsWith('/')) &&
    !startsAnotherUrl(value)
  ) {
    const sanitizedUrl = sanitizeParsedUrl(value, value.startsWith('/'));
    if (sanitizedUrl !== value) {
      return redactCapabilityPaths(sanitizedUrl);
    }
  }
  const sanitized = value
    .replace(EMBEDDED_ABSOLUTE_URL, match => sanitizeParsedUrl(match, false))
    .replace(
      EMBEDDED_PROTOCOL_RELATIVE_URL,
      (_match, prefix: string, url: string) => `${prefix}${sanitizeParsedUrl(url, true)}`
    )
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
type FragmentSanitization = { value: string; removed: boolean };

function sanitizeFragmentString(fragment: string, depth: number): FragmentSanitization {
  if (depth >= 5) return { value: fragment, removed: false };
  if (!fragment.includes('=')) {
    if (!/%3d/i.test(fragment) && !/%25/i.test(fragment)) {
      return { value: fragment, removed: false };
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(fragment);
    } catch {
      return { value: fragment, removed: false };
    }
    if (decoded === fragment) return { value: fragment, removed: false };
    const nested = sanitizeFragmentString(decoded, depth + 1);
    return { value: nested.removed ? nested.value : fragment, removed: nested.removed };
  }

  let removed = false;
  const sanitized = new URLSearchParams();
  new URLSearchParams(fragment).forEach((value, key) => {
    if (key.includes('=') || key.includes('&') || /%(?:3d|26|25)/i.test(key)) {
      const nestedInput = value ? `${key}&${value}` : key;
      const nested = sanitizeFragmentString(nestedInput, depth + 1);
      if (nested.removed) removed = true;
      if (nested.value) {
        new URLSearchParams(nested.value).forEach((nestedValue, nestedKey) => {
          sanitized.append(nestedKey, nestedValue);
        });
      }
      return;
    }
    if (isSensitiveParamName(key)) {
      removed = true;
      return;
    }
    let nextValue = value;
    if (value.includes('=') || /%(?:3d|26|25)/i.test(value)) {
      const nested = sanitizeFragmentString(value, depth + 1);
      if (nested.removed) {
        removed = true;
        nextValue = nested.value;
      }
    }
    sanitized.append(key, nextValue);
  });
  return { value: sanitized.toString(), removed };
}

export function sanitizeAnalyticsFragment(fragment: string): string {
  const result = sanitizeFragmentString(fragment, 0);
  return result.removed ? result.value : fragment;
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
    if (isSensitiveParamName(key)) return;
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
  const hasWhitespace = /\s/.test(value);

  const isHttp = HTTP_URL.test(value);
  const isProtocolRelative = value.startsWith('//');
  const isRootRelative = value.startsWith('/') && !isProtocolRelative;
  const isAbsolute = ABSOLUTE_URL.test(value);
  if (!isHttp && !isRootRelative && !isProtocolRelative && !isAbsolute) {
    return hasWhitespace ? sanitizeAnalyticsText(value) : value;
  }
  if (hasWhitespace && startsAnotherUrl(value)) {
    return sanitizeAnalyticsText(value);
  }

  try {
    const baseOrigin = typeof window === 'undefined' ? 'http://localhost' : window.origin;
    const url = new URL(value, baseOrigin);
    if (isHttp || isRootRelative || isProtocolRelative) {
      const rawPath = extractRawPath(value) ?? url.pathname;
      const rawSearch = url.searchParams.toString();
      const rawFragment = extractRawFragment(value);
      const sanitizedPathname = redactCapabilityPaths(rawPath);
      const sensitivePath =
        SENSITIVE_PATHS.has(url.pathname) || SENSITIVE_PATHS.has(sanitizedPathname);
      const sanitizedSearch = sensitivePath ? '' : sanitizeSearchParams(rawSearch);
      const sanitizedFragment = sensitivePath ? '' : sanitizeAnalyticsFragment(rawFragment);
      if (
        sanitizedPathname === rawPath &&
        sanitizedSearch === rawSearch &&
        sanitizedFragment === rawFragment
      ) {
        return value;
      }
      const suffix = `${sanitizedSearch ? `?${sanitizedSearch}` : ''}${
        sanitizedFragment ? `#${sanitizedFragment}` : ''
      }`;
      if (isProtocolRelative) {
        return `//${url.host}${sanitizedPathname}${suffix}`;
      }
      if (isRootRelative) {
        return `${url.origin}${sanitizedPathname}${suffix}`;
      }
      return `${url.protocol}//${url.host}${sanitizedPathname}${suffix}`;
    }

    return sanitizeParsedUrl(value, false);
  } catch {
    return value;
  }
}
