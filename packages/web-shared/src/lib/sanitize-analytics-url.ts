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

const EMBEDDED_ABSOLUTE_URL = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi;
const EMBEDDED_PROTOCOL_RELATIVE_URL = /(^|[\s"'=([<,`)])(\/\/[^\s"'<>`]+)/g;
const EMBEDDED_ROOT_RELATIVE_URL = /(^|[\s"'=([<,`)])(\/(?![/])[^\s"'<>`]*)/g;
const URL_DELIMITER_PAIRS: Record<string, string> = {
  ')': '(',
  ']': '[',
  '}': '{',
};

function isAnotherUrlToken(token: string): boolean {
  const trimmed = token.replace(/^[^a-z0-9/]+/i, '');
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) || trimmed.startsWith('//');
}

function trimTrailingUrlDelimiters(url: string): string {
  let bodyEnd = url.length;
  while (bodyEnd > 0 && /[.,;:!]/.test(url[bodyEnd - 1])) bodyEnd -= 1;
  const balances: Record<string, number> = { '(': 0, '[': 0, '{': 0 };
  for (let i = 0; i < bodyEnd; i += 1) {
    const char = url[i];
    if (char === '(') balances['('] += 1;
    else if (char === ')') balances['('] -= 1;
    else if (char === '[') balances['['] += 1;
    else if (char === ']') balances['['] -= 1;
    else if (char === '{') balances['{'] += 1;
    else if (char === '}') balances['{'] -= 1;
  }
  let end = bodyEnd;
  while (end > 0) {
    const close = url[end - 1];
    const open = URL_DELIMITER_PAIRS[close];
    if (!open) break;
    if (balances[open] >= 0) break;
    balances[open] += 1;
    end -= 1;
  }
  return end === url.length ? url : url.slice(0, end);
}

function isQueryContinuationToken(token: string): boolean {
  const separator = token.indexOf('&');
  if (separator === -1) return false;
  return separator === 0 || token.indexOf('=', separator) !== -1;
}

function extendUrlToken(
  value: string,
  urlStart: number,
  urlEnd: number
): { text: string; end: number } {
  const url = value.slice(urlStart, urlEnd);
  let hasQueryOrFragment = /[?#]/.test(url);

  let cursor = urlEnd;
  let lastQualifiedEnd = urlEnd;
  while (cursor < value.length) {
    const whitespace = /^\s+/.exec(value.slice(cursor));
    if (!whitespace) break;
    const tokenStart = cursor + whitespace[0].length;
    const tokenMatch = /^\S+/.exec(value.slice(tokenStart));
    if (!tokenMatch) break;
    const token = tokenMatch[0];
    const tokenEnd = tokenStart + token.length;
    if (isAnotherUrlToken(token)) break;

    const startsQueryOrFragment = token.startsWith('?') || token.startsWith('#');
    if (!hasQueryOrFragment) {
      if (lastQualifiedEnd !== cursor || !startsQueryOrFragment) break;
      hasQueryOrFragment = true;
      lastQualifiedEnd = tokenEnd;
      cursor = tokenEnd;
      continue;
    }

    const continuesParam = /[?&#=]/.test(value[cursor - 1] ?? '');
    if (lastQualifiedEnd === cursor && (startsQueryOrFragment || token.startsWith('='))) {
      lastQualifiedEnd = tokenEnd;
      cursor = tokenEnd;
      continue;
    }
    const trimmed = token.replace(/^[^a-z0-9/]+/i, '');
    if (trimmed.startsWith('/')) {
      if (!continuesParam && (!isQueryContinuationToken(token) || token.includes('?'))) break;
      lastQualifiedEnd = tokenEnd;
      cursor = tokenEnd;
      continue;
    }
    if (continuesParam || isQueryContinuationToken(token)) lastQualifiedEnd = tokenEnd;
    cursor = tokenEnd;
  }

  return lastQualifiedEnd === urlEnd
    ? { text: url, end: urlEnd }
    : { text: value.slice(urlStart, lastQualifiedEnd), end: lastQualifiedEnd };
}

function sanitizeTextUrls(
  value: string,
  pattern: RegExp,
  urlGroup: number,
  keepRelative: boolean
): string {
  let out = '';
  let last = 0;
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) {
    const matchedUrl = match[urlGroup];
    const urlStart = match.index + match[0].length - matchedUrl.length;
    if (urlStart < last) {
      pattern.lastIndex = match.index + match[0].length;
      continue;
    }
    const urlText = trimTrailingUrlDelimiters(matchedUrl);
    if (!urlText) {
      pattern.lastIndex = match.index + match[0].length;
      continue;
    }
    const extended = extendUrlToken(value, urlStart, urlStart + urlText.length);
    const parsedText = extended.text.replace(/\s+(?=[?#])/g, '').replace(/([?#])\s+/g, '$1');
    const sanitized = sanitizeParsedUrl(parsedText, keepRelative);
    out += value.slice(last, urlStart) + (sanitized === parsedText ? extended.text : sanitized);
    last = extended.end;
    pattern.lastIndex = extended.end;
  }
  return out + value.slice(last);
}

function sanitizeParsedUrl(value: string, keepRelative: boolean): string {
  try {
    const baseOrigin = typeof window === 'undefined' ? 'https://example.test' : window.origin;
    const url = new URL(value, baseOrigin);
    const rawPath = url.pathname;
    const rawSearch = url.searchParams.toString();
    const rawFragment = url.hash.slice(1);
    const sanitizedPathname = redactCapabilityPaths(rawPath);
    const sensitivePath = SENSITIVE_PATHS.has(rawPath) || SENSITIVE_PATHS.has(sanitizedPathname);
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
  const sanitized = sanitizeTextUrls(
    sanitizeTextUrls(
      sanitizeTextUrls(value, EMBEDDED_ABSOLUTE_URL, 0, false),
      EMBEDDED_PROTOCOL_RELATIVE_URL,
      2,
      true
    ),
    EMBEDDED_ROOT_RELATIVE_URL,
    2,
    true
  );
  return redactCapabilityPaths(sanitized);
}

/**
 * A fragment carrying key-value pairs (the UTS confirmation returns its one-time code as
 * `#confirm_code=...`) gets the same sensitive-key policy as a query string. A plain
 * anchor fragment (`#top`) carries no pairs and is kept.
 */
type FragmentSanitization = { value: string; removed: boolean };

const MAX_FRAGMENT_DECODE_DEPTH = 16;

function decodeFragmentRun(run: string): string {
  return run
    .split(/(%2[bB])/g)
    .map(part => {
      if (/^%2[bB]$/.test(part)) return part;
      try {
        return decodeURIComponent(part);
      } catch {
        return part.replace(/%[0-9a-fA-F]{2}/g, escape => {
          try {
            return decodeURIComponent(escape);
          } catch {
            return escape;
          }
        });
      }
    })
    .join('');
}

function decodeFragmentPercent(value: string): string | null {
  if (!/%[0-9a-fA-F]{2}/.test(value)) return null;
  let changed = false;
  const decoded = value.replace(/(?:%[0-9a-fA-F]{2})+/g, run => {
    const next = decodeFragmentRun(run);
    if (next !== run) changed = true;
    return next;
  });
  return changed ? decoded : null;
}

function sanitizeFragmentString(fragment: string, depth: number): FragmentSanitization {
  if (depth >= MAX_FRAGMENT_DECODE_DEPTH) {
    return decodeFragmentPercent(fragment) === null
      ? { value: fragment, removed: false }
      : { value: '', removed: true };
  }

  let decoded = fragment;
  let layers = 0;
  while (depth + layers < MAX_FRAGMENT_DECODE_DEPTH) {
    const next = decodeFragmentPercent(decoded);
    if (next === null) break;
    decoded = next;
    layers += 1;
  }
  if (depth + layers >= MAX_FRAGMENT_DECODE_DEPTH && decodeFragmentPercent(decoded) !== null) {
    return { value: '', removed: true };
  }
  if (!decoded.includes('=')) return { value: fragment, removed: false };

  let removed = false;
  const sanitized = new URLSearchParams();
  new URLSearchParams(decoded).forEach((value, key) => {
    if (isSensitiveParamName(key)) {
      removed = true;
      return;
    }
    let nextValue = value;
    if (nextValue.includes('=') || nextValue.includes('&')) {
      const nested = sanitizeFragmentString(nextValue, depth + layers + 1);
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
  if (/\s/.test(value)) return sanitizeAnalyticsText(value);

  const isHttp = HTTP_URL.test(value);
  const isProtocolRelative = value.startsWith('//');
  const isRootRelative = value.startsWith('/') && !isProtocolRelative;
  const isAbsolute = ABSOLUTE_URL.test(value);
  if (!isHttp && !isRootRelative && !isProtocolRelative && !isAbsolute) {
    return value;
  }

  try {
    const baseOrigin = typeof window === 'undefined' ? 'http://localhost' : window.origin;
    const url = new URL(value, baseOrigin);
    if (isHttp || isRootRelative || isProtocolRelative) {
      const rawPath = url.pathname;
      const rawSearch = url.searchParams.toString();
      const rawFragment = url.hash.slice(1);
      const sanitizedPathname = redactCapabilityPaths(rawPath);
      const sensitivePath = SENSITIVE_PATHS.has(rawPath) || SENSITIVE_PATHS.has(sanitizedPathname);
      const sanitizedSearch = sensitivePath ? '' : sanitizeSearchParams(rawSearch);
      const sanitizedFragment = sensitivePath ? '' : sanitizeAnalyticsFragment(rawFragment);
      if (
        sanitizedPathname === rawPath &&
        sanitizedSearch === rawSearch &&
        sanitizedFragment === rawFragment
      ) {
        return redactCapabilityPaths(value);
      }
      const suffix = `${sanitizedSearch ? `?${sanitizedSearch}` : ''}${
        sanitizedFragment ? `#${sanitizedFragment}` : ''
      }`;
      if (isProtocolRelative) {
        return redactCapabilityPaths(`//${url.host}${sanitizedPathname}${suffix}`);
      }
      if (isRootRelative) {
        return redactCapabilityPaths(`${url.origin}${sanitizedPathname}${suffix}`);
      }
      return redactCapabilityPaths(`${url.protocol}//${url.host}${sanitizedPathname}${suffix}`);
    }

    return redactCapabilityPaths(sanitizeParsedUrl(value, false));
  } catch {
    return value;
  }
}
