import {
  isIpAddress,
  isLoopbackIp,
  isPrivateHostname,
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
  if (isPrivateHostname(hostname)) {
    return true;
  }
  if (isIpAddress(hostname)) {
    return !isPublicIp(hostname);
  }
  if (hostname.includes(':')) {
    return true;
  }
  return !hostname.includes('.');
};

const isLoopbackHostname = (hostname: string): boolean => {
  const normalized = hostname.toLowerCase().replace(/\.+$/u, '');
  return normalized === 'localhost' || isLoopbackIp(normalized);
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
