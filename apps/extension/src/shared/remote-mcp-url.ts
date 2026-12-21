import {
  normalizeRemoteMcpUrl as normalizeSharedRemoteMcpUrl,
  RemoteMcpUrlError,
} from '@kilocode/app-shared/utils';
import type { RemoteMcpUrlProblem } from '@kilocode/app-shared/utils';
import { isIpAddress, isPublicIp } from '@kilocode/uts-contracts';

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
  if (isIpAddress(hostname) || hostname.includes(':') || /^[0-9.]+$/u.test(hostname)) {
    return !isPublicIp(hostname);
  }
  return !hostname.includes('.');
};

const isLoopbackIpv4 = (hostname: string): boolean => {
  const parts = hostname.split('.');
  return (
    parts.length === 4 &&
    parts.every(part => /^\d{1,3}$/u.test(part)) &&
    parts.map(Number).join('.') === '127.0.0.1'
  );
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
