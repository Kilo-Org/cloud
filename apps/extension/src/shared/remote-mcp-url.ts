const parseUrl = (value: string): URL | undefined => {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
};

export const normalizeRemoteMcpUrl = (value: string): string => {
  const trimmed = value.trim();
  const url = parseUrl(trimmed);

  if (url === undefined) {
    throw new Error('Remote MCP URL must be a valid URL.');
  }

  if (url.username.length > 0 || url.password.length > 0) {
    throw new Error('Remote MCP URL must not include credentials.');
  }

  if (trimmed.includes('#')) {
    throw new Error('Remote MCP URL must not include a fragment.');
  }

  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1'))
  ) {
    throw new Error('Remote MCP URL must use HTTPS unless it points to localhost.');
  }

  const queryIndex = trimmed.indexOf('?');
  const endpoint = queryIndex === -1 ? trimmed : trimmed.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : trimmed.slice(queryIndex);
  const normalizedEndpoint = url.pathname === '/' ? endpoint : endpoint.replaceAll(/\/+$/g, '');

  return `${normalizedEndpoint}${query}`;
};

const parseIpv4 = (hostname: string): readonly number[] | undefined => {
  const parts = hostname.split('.');
  if (parts.length !== 4) {
    return undefined;
  }
  const octets = parts.map(part => (/^\d{1,3}$/u.test(part) ? Number(part) : Number.NaN));
  return octets.some(octet => !Number.isInteger(octet) || octet < 0 || octet > 255)
    ? undefined
    : octets;
};

const isNonPublicIpv4 = ([first = 0, second = 0, third = 0]: readonly number[]): boolean =>
  first === 0 ||
  first === 10 ||
  first === 127 ||
  (first === 100 && second >= 64 && second <= 127) ||
  (first === 169 && second === 254) ||
  (first === 172 && second >= 16 && second <= 31) ||
  (first === 192 && second === 0 && (third === 0 || third === 2)) ||
  (first === 192 && second === 168) ||
  (first === 198 && (second === 18 || second === 19)) ||
  (first === 198 && second === 51 && third === 100) ||
  (first === 203 && second === 0 && third === 113) ||
  first >= 224;

const expandIpv6 = (hostname: string): readonly number[] | undefined => {
  const withoutZone = hostname.split('%')[0] ?? '';
  const embeddedIpv4 = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/u.exec(withoutZone);
  const embeddedAddress = embeddedIpv4?.[1];
  let value = withoutZone;
  if (embeddedAddress !== undefined) {
    const ipv4 = parseIpv4(embeddedAddress);
    if (ipv4 === undefined) {
      return undefined;
    }
    const [first = 0, second = 0, third = 0, fourth = 0] = ipv4;
    const replacement = `${((first << 8) | second).toString(16)}:${((third << 8) | fourth).toString(16)}`;
    value = value.slice(0, -embeddedAddress.length) + replacement;
  }
  const halves = value.split('::');
  if (halves.length > 2) {
    return undefined;
  }
  const parseGroups = (part: string): number[] | undefined => {
    if (part === '') {
      return [];
    }
    const groups = part.split(':');
    const parsed: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/iu.test(group)) {
        return undefined;
      }
      parsed.push(Number.parseInt(group, 16));
    }
    return parsed;
  };
  const left = parseGroups(halves[0] ?? '');
  const right = halves.length === 2 ? parseGroups(halves[1] ?? '') : [];
  if (left === undefined || right === undefined) {
    return undefined;
  }
  if (halves.length === 1) {
    return left.length === 8 ? left : undefined;
  }
  const missing = 8 - left.length - right.length;
  if (missing < 0) {
    return undefined;
  }
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
};

const isNonPublicIpv6 = (hostname: string): boolean => {
  const groups = expandIpv6(hostname);
  if (groups === undefined) {
    return true;
  }
  const [
    first = 0,
    second = 0,
    third = 0,
    fourth = 0,
    fifth = 0,
    sixth = 0,
    seventh = 0,
    eighth = 0,
  ] = groups;
  // Unspecified (::), loopback (::1), IPv4-compatible (::/96),
  // IPv4-translated (::ffff:0:0:0/96), and discard-only (100::/64).
  if (first === 0 && second === 0 && third === 0 && fourth === 0) {
    if (fifth === 0 && sixth === 0) {
      return true;
    }
    if (fifth === 65_535 && sixth === 0) {
      return true;
    }
  }
  if (first === 256 && second === 0 && third === 0 && fourth === 0) {
    return true;
  }
  // Teredo (2001::/32), benchmarking (2001:2::/48), and documentation (2001:db8::/32).
  if (first === 8193 && (second === 0 || second === 3512)) {
    return true;
  }
  if (first === 8193 && second === 2 && third === 0) {
    return true;
  }
  // IPv6 masks expressed in decimal: fc00::/7, fe80::/10, fec0::/10, ff00::/8.
  if ((first & 65_024) === 64_512 || (first & 65_472) === 65_152 || (first & 65_472) === 65_216) {
    return true;
  }
  if ((first & 65_280) === 65_280) {
    return true;
  }
  // IPv4-mapped (::ffff:0:0/96) delegates to the IPv4 classifier.
  if (
    first === 0 &&
    second === 0 &&
    third === 0 &&
    fourth === 0 &&
    fifth === 0 &&
    sixth === 65_535
  ) {
    const firstOctet = seventh >> 8;
    const secondOctet = seventh & 255;
    const thirdOctet = eighth >> 8;
    const fourthOctet = eighth & 255;
    return isNonPublicIpv4([firstOctet, secondOctet, thirdOctet, fourthOctet]);
  }
  // NAT64 (64:ff9b::/96, 64:ff9b:1::/48) and 6to4 (2002::/16).
  if (first === 100 && second === 65_435) {
    return true;
  }
  return first === 8194;
};

const NON_PUBLIC_HOST_SUFFIXES = new Set([
  'corp',
  'home',
  'home.arpa',
  'internal',
  'intranet',
  'lan',
  'local',
  'localdomain',
  'localhost',
]);

const hasNonPublicHostSuffix = (hostname: string): boolean => {
  for (const suffix of NON_PUBLIC_HOST_SUFFIXES) {
    if (hostname === suffix || hostname.endsWith(`.${suffix}`)) {
      return true;
    }
  }
  return false;
};

/**
 * True for loopback, private, link-local, unspecified, multicast, reserved, and
 * single-label hostnames/IPs that must not be reached over a public network.
 */
export const isNonPublicHostname = (rawHostname: string): boolean => {
  let hostname = rawHostname.toLowerCase();
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    hostname = hostname.slice(1, -1);
  }
  hostname = hostname.replace(/\.+$/u, '');
  if (hostname === '') {
    return true;
  }
  if (hasNonPublicHostSuffix(hostname)) {
    return true;
  }
  const ipv4 = parseIpv4(hostname);
  if (ipv4 !== undefined) {
    return isNonPublicIpv4(ipv4);
  }
  if (hostname.includes(':')) {
    return isNonPublicIpv6(hostname);
  }
  return !hostname.includes('.');
};

const isLoopbackIpv4 = (hostname: string): boolean => {
  const ipv4 = parseIpv4(hostname);
  return ipv4?.[0] === 127 && ipv4[1] === 0 && ipv4[2] === 0 && ipv4[3] === 1;
};

const isLoopbackHostname = (hostname: string): boolean => {
  const normalized = hostname.toLowerCase();
  return normalized === 'localhost' || isLoopbackIpv4(normalized);
};

const SAME_ORIGIN_MESSAGE = 'Remote MCP requests must stay on the configured server origin.';

/**
 * Enforces the network trust boundary for one HTTP request issued on behalf of
 * a configured remote MCP server. Same-origin requests are allowed (including
 * localhost HTTP dev servers); cross-origin requests are only allowed for OAuth
 * flows and only to public HTTPS origins.
 */
export const assertAllowedRemoteMcpRequestUrl = (
  target: URL,
  serverUrl: URL,
  options: { readonly allowCrossOrigin?: boolean } = {}
): void => {
  if (target.username !== '' || target.password !== '') {
    throw new Error('Remote MCP requests must not include credentials.');
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    throw new Error('Remote MCP requests must use HTTPS.');
  }
  if (target.origin === serverUrl.origin) {
    if (
      target.protocol === 'https:' ||
      (serverUrl.protocol === 'http:' && isLoopbackHostname(serverUrl.hostname))
    ) {
      return;
    }
    throw new Error(SAME_ORIGIN_MESSAGE);
  }
  if (options.allowCrossOrigin !== true) {
    throw new Error(SAME_ORIGIN_MESSAGE);
  }
  if (target.protocol !== 'https:') {
    throw new Error('Remote MCP OAuth endpoints must use HTTPS.');
  }
  if (isNonPublicHostname(target.hostname)) {
    throw new Error('Remote MCP OAuth endpoints must use a public host.');
  }
};
