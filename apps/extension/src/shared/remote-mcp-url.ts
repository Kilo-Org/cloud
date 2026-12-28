import {
  isPublicIp,
  normalizeRemoteMcpUrl as normalizeSharedRemoteMcpUrl,
  RemoteMcpUrlError,
} from '@kilocode/app-shared/utils';
import type { RemoteMcpUrlProblem } from '@kilocode/app-shared/utils';

const REMOTE_MCP_URL_ERROR_MESSAGES = {
  credentials: 'Remote MCP URL must not include credentials.',
  fragment: 'Remote MCP URL must not include a fragment.',
  insecureEndpoint: 'Remote MCP URL must use HTTPS unless it points to localhost.',
  invalidUrl: 'Remote MCP URL must be a valid URL.',
} satisfies Record<RemoteMcpUrlProblem, string>;

export const normalizeRemoteMcpUrl = (value: string): string => {
  try {
    return normalizeSharedRemoteMcpUrl(value);
  } catch (error) {
    if (error instanceof RemoteMcpUrlError) {
      throw new TypeError(REMOTE_MCP_URL_ERROR_MESSAGES[error.problem], { cause: error });
    }
    throw error;
  }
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

const expandIpv6 = (hostname: string): readonly number[] | undefined => {
  const withoutZone = hostname.split('%')[0] ?? '';
  const embeddedIpv4 = /(?:^|:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/u.exec(withoutZone);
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
  if (missing <= 0) {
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
  // IPv4-mapped (::ffff:0:0/96) delegates to the IPv4 classifier.
  // This preserves the allowance for mapped public IPv4 addresses.
  if (
    first === 0 &&
    second === 0 &&
    third === 0 &&
    fourth === 0 &&
    fifth === 0 &&
    sixth === 65_535
  ) {
    const octets = [seventh >> 8, seventh & 255, eighth >> 8, eighth & 255];
    return !isPublicIp(octets.join('.'));
  }
  const canonical = groups.map(group => group.toString(16)).join(':');
  return !isPublicIp(canonical);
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
  if (parseIpv4(hostname) !== undefined) {
    return !isPublicIp(hostname);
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
