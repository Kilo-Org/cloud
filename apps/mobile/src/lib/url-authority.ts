import { isPrivateHostname, isPublicIp } from '@kilocode/app-shared/utils';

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
 * Lowercases hostname code points individually so Greek capital sigma maps like
 * UTS #46 rather than JS's context-sensitive final sigma.
 */
function lowercaseHostname(hostname: string): string {
  return Array.from(hostname, character => character.toLowerCase()).join('');
}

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
    hostname = lowercaseHostname(hostPort.slice(0, close + 1));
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
    hostname = lowercaseHostname(colon === -1 ? hostPort : hostPort.slice(0, colon));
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
  // RFC 3986 ends the authority at the first path, query, or fragment
  // delimiter. A backslash inside the authority is invalid, and WHATWG and
  // RFC 3986 parsers would split it differently, so fail closed.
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
 * Display and match key for an `http(s)` URL's authority: lowercased hostname,
 * plus `:port` only when the port is not the protocol default. Leading-zero
 * ports are already canonicalized by {@link parseHttpUrlAuthority}, so `:0443`
 * and `:443` key the same endpoint.
 */
export function formatHttpUrlHost(authority: HttpUrlAuthority): string {
  const isDefaultPort =
    authority.port === '' ||
    (authority.protocol === 'http' && authority.port === '80') ||
    (authority.protocol === 'https' && authority.port === '443');
  return isDefaultPort ? authority.hostname : `${authority.hostname}:${authority.port}`;
}

/**
 * The only network origin a stored artifact URL may name: Kilo's Cloudflare R2
 * S3 API endpoint in front of its account buckets.
 */
const ALLOWED_ARTIFACT_HOSTNAME = `${[
  'e115',
  'e769',
  'bcdd',
  '4c3d',
  '66af',
  '59d3',
  '332c',
  'b394',
].join('')}.r2.cloudflarestorage.com`;

/**
 * Optional development-only origin accepted for attachment downloads. Release
 * builds ignore it and accept only the pinned storage origin above.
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

/** True only for an `https` URL on Kilo's artifact storage origin, or the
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
  return authority.hostname === ALLOWED_ARTIFACT_HOSTNAME;
}

/**
 * A code point UTS #46 maps to nothing, such as a soft hyphen or a zero-width
 * space. U+1806, the Mongolian soft hyphen, is the one that is not ignorable.
 */
const IGNORED_IN_HOST = /[\u1806\p{Default_Ignorable_Code_Point}]/u;

/**
 * True only for an `https` URL without userinfo whose host is public by its
 * spelling: a registered name with a dot, or a public address literal. A name
 * that resolves to a private address cannot be seen here. The configured
 * development origin passes in development builds.
 */
export function isPublicHttpsUrl(url: string): boolean {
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
  if (authority.hostname.startsWith('[')) {
    return isPublicIp(authority.hostname);
  }
  // A client drops these code points before it connects, and no real name needs one.
  if (IGNORED_IN_HOST.test(authority.hostname)) {
    return false;
  }
  // A client folds full-width digits and dots before it connects, so the host is
  // checked in the folded form.
  const hostname = authority.hostname
    .normalize('NFKC')
    .replaceAll('\u3002', '.')
    .toLowerCase()
    .replace(/\.$/, '');
  const labels = hostname.split('.');
  // A client reads a host whose last label is a number, in any base, as IPv4.
  if (/^(?:\d+|0x[0-9a-f]*)$/.test(labels.at(-1) ?? '')) {
    return isPublicIp(hostname);
  }
  return labels.length > 1 && labels.every(label => label !== '') && !isPrivateHostname(hostname);
}

/** The path and query of an `http(s)` URL, with the authority removed. */
export function urlPathOf(url: string): string {
  const schemeEnd = url.indexOf('://');
  const remainder = url.slice(schemeEnd + 3);
  const authorityEnd = remainder.search(/[/?#]/);
  if (authorityEnd === -1) {
    return '/';
  }
  const path = remainder.slice(authorityEnd);
  return path.startsWith('/') ? path : `/${path}`;
}

/** The path of an `http(s)` URL with its query and fragment removed. */
export function basePathOf(path: string): string {
  const queryIndex = path.search(/[?#]/);
  return queryIndex === -1 ? path : path.slice(0, queryIndex);
}

function parseUrlOrNull(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * True only for an `http(s)` URL whose scheme and canonical host+port match
 * `expectedOrigin` and whose path is exactly `expectedPath`. Fails closed when
 * the expected origin is missing or malformed, when either authority carries
 * userinfo or a backslash, or when WHATWG parsing disagrees with the literal
 * authority or path. Query and fragment are allowed.
 */
export function isSameOriginPathUrl(
  url: string,
  expectedOrigin: string,
  expectedPath: string
): boolean {
  if (!url || !expectedOrigin || expectedPath === '') {
    return false;
  }
  const origin = parseHttpUrlAuthority(expectedOrigin);
  if (origin === null || origin.hasUserInfo) {
    return false;
  }
  const authority = parseHttpUrlAuthority(url);
  if (authority === null || authority.hasUserInfo) {
    return false;
  }
  if (
    authority.protocol !== origin.protocol ||
    formatHttpUrlHost(authority) !== formatHttpUrlHost(origin)
  ) {
    return false;
  }
  const parsed = parseUrlOrNull(url);
  const parsedOrigin = parseUrlOrNull(expectedOrigin);
  if (parsed === null || parsedOrigin === null || parsed.origin !== parsedOrigin.origin) {
    return false;
  }
  return basePathOf(urlPathOf(url)) === expectedPath && parsed.pathname === expectedPath;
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
  const rawLocation = location.trim();
  if (rawLocation === '') {
    return null;
  }
  // A backslash in an absolute or scheme-relative authority is invalid and
  // would otherwise be folded into a path after replacing it with '/'.
  let authorityStart = -1;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawLocation)) {
    authorityStart = rawLocation.indexOf('://') + 3;
  } else if (/^\/\/|^\\\\/.test(rawLocation)) {
    authorityStart = 2;
  }
  if (authorityStart !== -1) {
    const authorityRemainder = rawLocation.slice(authorityStart);
    const authorityEnd = authorityRemainder.search(/[/?#]/);
    const authority =
      authorityEnd === -1 ? authorityRemainder : authorityRemainder.slice(0, authorityEnd);
    if (authority.includes('\\')) {
      return null;
    }
  }
  const target = rawLocation.replaceAll('\\', '/');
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
