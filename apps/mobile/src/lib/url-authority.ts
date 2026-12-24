/**
 * The parts of an `http(s)` URL's authority, split the way the native client
 * reads them. One parser serves every destination check.
 */
export type HttpUrlAuthority = {
  /** Lowercased scheme. */
  protocol: 'http' | 'https';
  /** Lowercased hostname; a bracketed IPv6 literal keeps its brackets. */
  hostname: string;
  /** WHATWG-canonical numeric port, or `''` when the URL carries none. */
  port: string;
  /** True when the authority carries userinfo before the host. */
  hasUserInfo: boolean;
};

const IPV6_HOSTNAME_PATTERN = /^\[[0-9a-f:.]+\]$/;
const REGISTERED_HOSTNAME_PATTERN = /^[a-z0-9\u00A1-\uFFFF._-]+$/;
const PORT_PATTERN = /^\d+$/;

/**
 * Splits an authority's host and port, or reports null for a shape that does not
 * name a resolvable endpoint. An IPv6 host keeps its brackets; every other host
 * is lowercased and restricted to registered-name characters.
 */
function parseAuthorityHost(hostPort: string): { hostname: string; port: string } | null {
  let hostname = '';
  let port = '';
  if (hostPort.startsWith('[')) {
    const close = hostPort.indexOf(']');
    if (close === -1) {
      return null;
    }
    hostname = hostPort.slice(0, close + 1).toLowerCase();
    const afterBracket = hostPort.slice(close + 1);
    if (afterBracket === '') {
      port = '';
    } else if (afterBracket.startsWith(':')) {
      port = afterBracket.slice(1);
    } else {
      return null;
    }
    if (!IPV6_HOSTNAME_PATTERN.test(hostname)) {
      return null;
    }
  } else {
    const colon = hostPort.indexOf(':');
    hostname = (colon === -1 ? hostPort : hostPort.slice(0, colon)).toLowerCase();
    port = colon === -1 ? '' : hostPort.slice(colon + 1);
    if (port.includes(':') || !REGISTERED_HOSTNAME_PATTERN.test(hostname)) {
      return null;
    }
  }
  if (port !== '' && !PORT_PATTERN.test(port)) {
    return null;
  }
  return { hostname, port };
}

/**
 * Parse an `http(s)` URL's authority, or null when the URL is not `http(s)` or
 * its authority is malformed. A port above the 16-bit maximum reports null too,
 * matching WHATWG parsing.
 */
export function parseHttpUrlAuthority(uri: string): HttpUrlAuthority | null {
  const schemeEnd = uri.indexOf('://');
  if (schemeEnd === -1) {
    return null;
  }
  const protocol = uri.slice(0, schemeEnd).toLowerCase();
  if (protocol !== 'http' && protocol !== 'https') {
    return null;
  }
  // The authority ends at the first RFC 3986 delimiter. A backslash does not
  // end it for native RFC 3986 parsers, so an authority carrying one cannot be
  // read consistently across parsers and is rejected.
  const remainder = uri.slice(schemeEnd + 3);
  const authorityEnd = remainder.search(/[/?#]/);
  const authority = authorityEnd === -1 ? remainder : remainder.slice(0, authorityEnd);
  if (authority.includes('\\')) {
    return null;
  }
  // Userinfo ends at the last '@' in the authority; a path '@' is already
  // excluded above and can never be promoted to the host.
  const userInfoEnd = authority.lastIndexOf('@');
  const host = parseAuthorityHost(authority.slice(userInfoEnd + 1));
  if (host === null) {
    return null;
  }
  // WHATWG parses the port as a number: leading zeros drop and a port above
  // the 16-bit maximum fails. Canonicalize to that numeric endpoint or fail
  // closed, so `:0443` names the same endpoint as `:443`.
  let port = '';
  if (host.port !== '') {
    const portNumber = Number(host.port);
    if (portNumber > 65_535) {
      return null;
    }
    port = String(portNumber);
  }
  return { protocol, hostname: host.hostname, port, hasUserInfo: userInfoEnd !== -1 };
}

/**
 * The only network origin family a stored artifact URL may name: R2's S3 API
 * endpoint in front of account buckets.
 */
const ALLOWED_ARTIFACT_HOST_SUFFIX = '.r2.cloudflarestorage.com';

/** An R2 account id is the endpoint's only host label: 32 lowercase hex digits. */
const R2_ACCOUNT_LABEL = /^[0-9a-f]{32}$/;

/**
 * Optional development-only origin accepted for attachment downloads. Release
 * builds ignore it and accept only the storage origin family above.
 */
function isAllowedDevOrigin(authority: HttpUrlAuthority): boolean {
  if (!__DEV__) {
    return false;
  }
  const configuredValue = process.env.EXPO_PUBLIC_ARTIFACT_DEV_ORIGIN;
  const configured = configuredValue?.trim();
  if (!configured) {
    return false;
  }
  const origin = parseHttpUrlAuthority(configured);
  if (origin === null || origin.hasUserInfo) {
    return false;
  }
  return (
    authority.protocol === origin.protocol &&
    authority.hostname === origin.hostname &&
    authority.port === origin.port
  );
}

/** True only for an `https` URL on the artifact storage origin family, or the
 *  configured development origin when development builds allow one. */
export function isAllowedArtifactUrl(url: string): boolean {
  const authority = parseHttpUrlAuthority(url);
  if (authority === null || authority.hasUserInfo) {
    return false;
  }
  if (isAllowedDevOrigin(authority)) {
    return true;
  }
  if (authority.protocol !== 'https') {
    return false;
  }
  // A non-default port would reach a service this allowlist says nothing about.
  if (authority.port !== '' && authority.port !== '443') {
    return false;
  }
  if (!authority.hostname.endsWith(ALLOWED_ARTIFACT_HOST_SUFFIX)) {
    return false;
  }
  const accountLabel = authority.hostname.slice(
    0,
    authority.hostname.length - ALLOWED_ARTIFACT_HOST_SUFFIX.length
  );
  return R2_ACCOUNT_LABEL.test(accountLabel);
}

/** The path and query of an `http(s)` URL, with the authority removed. */
function urlPathOf(url: string): string {
  const schemeEnd = url.indexOf('://');
  const remainder = url.slice(schemeEnd + 3);
  const authorityEnd = remainder.search(/[/?#]/);
  return authorityEnd === -1 ? '/' : remainder.slice(authorityEnd);
}

/** The path of an `http(s)` URL with its query and fragment removed. */
function basePathOf(path: string): string {
  const queryIndex = path.search(/[?#]/);
  return queryIndex === -1 ? path : path.slice(0, queryIndex);
}

/**
 * Resolve a relative reference against the path it answered for, per RFC 3986:
 * a leading `/` replaces the path, a leading `?` keeps it and replaces the
 * query, and anything else replaces the last segment. Dot segments resolve
 * against the origin root, so the result never climbs above it.
 */
function resolveRelativePath(from: string, target: string): string {
  const basePath = basePathOf(urlPathOf(from));
  const directory = basePath.endsWith('/')
    ? basePath
    : basePath.slice(0, basePath.lastIndexOf('/') + 1);
  let resolved = target;
  if (target.startsWith('?')) {
    resolved = `${basePath}${target}`;
  } else if (!target.startsWith('/')) {
    resolved = `${directory}${target}`;
  }
  const queryIndex = resolved.search(/[?#]/);
  const resolvedPath = queryIndex === -1 ? resolved : resolved.slice(0, queryIndex);
  const suffix = queryIndex === -1 ? '' : resolved.slice(queryIndex);
  const segments: string[] = [];
  for (const segment of resolvedPath.split('/')) {
    if (segment === '..') {
      segments.pop();
    } else if (segment !== '.') {
      segments.push(segment);
    }
  }
  const path = segments.join('/');
  return `${path.startsWith('/') ? path : `/${path}`}${suffix}`;
}

/**
 * True when an absolute or scheme-relative reference carries a backslash in
 * its authority outside the RFC 3986 delimiters.
 */
function authorityHasBackslash(url: string): boolean {
  const schemeMatch = /^[a-z][a-z0-9+.-]*:\/\//i.exec(url);
  let authorityStart = -1;
  if (url.startsWith('//')) {
    authorityStart = 2;
  } else if (schemeMatch !== null) {
    authorityStart = schemeMatch[0].length;
  }
  if (authorityStart === -1) {
    return false;
  }
  const remainder = url.slice(authorityStart);
  const authorityEnd = remainder.search(/[/?#]/);
  const authority = authorityEnd === -1 ? remainder : remainder.slice(0, authorityEnd);
  return authority.includes('\\');
}

/**
 * The URL a redirect's `Location` points at, or null when it must not be
 * followed.
 *
 * An absolute target is adjudicated on its own. A relative one is resolved
 * against the URL it answered for, while the origin stays the one already
 * validated, so a hop can be followed without leaving that origin.
 */
export function resolveAllowedRedirectTarget(
  from: string,
  location: string | null,
  isAllowed: (url: string) => boolean = isAllowedArtifactUrl
): string | null {
  if (location === null) {
    return null;
  }
  const trimmed = location.trim();
  if (trimmed === '' || authorityHasBackslash(trimmed)) {
    return null;
  }
  const target = trimmed.replaceAll('\\', '/');
  // A scheme-relative reference names its own host, so it is adjudicated like
  // an absolute one.
  if (target.startsWith('//')) {
    const absolute = `https:${target}`;
    return isAllowed(absolute) ? absolute : null;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
    return isAllowed(target) ? target : null;
  }
  const origin = parseHttpUrlAuthority(from);
  if (origin === null || origin.hasUserInfo) {
    return null;
  }
  if (!isAllowed(from)) {
    return null;
  }
  const authority = origin.port === '' ? origin.hostname : `${origin.hostname}:${origin.port}`;
  const resolved = `${origin.protocol}://${authority}${resolveRelativePath(from, target)}`;
  return isAllowed(resolved) ? resolved : null;
}
