/**
 * Destination policy for outbound remote MCP requests.
 *
 * A remote MCP server can point OAuth discovery at arbitrary URLs. Every
 * request therefore has to stay on HTTPS, on a public host, on a public
 * resolved address, and without embedded credentials — unless it targets the
 * exact origin of a loopback server the caller configured. Nothing here uses a
 * platform API.
 */

import { isIpLiteral, isLoopbackAddress, isPublicAddress } from './address.js';
import type { RemoteMcpAbort } from './http.js';

type ResolveHostAddresses = (
  hostname: string,
  signal: RemoteMcpAbort
) => Promise<readonly string[]>;

const blockedExactHostnames = new Set([
  'localhost',
  'local',
  'internal',
  'home.arpa',
  'localdomain',
]);

const blockedHostnameSuffixes = [
  '.localhost',
  '.local',
  '.internal',
  '.home.arpa',
  '.localdomain',
] as const;

const isPublicHostname = (hostname: string): boolean => {
  if (blockedExactHostnames.has(hostname)) {
    return false;
  }
  if (blockedHostnameSuffixes.some(suffix => hostname.endsWith(suffix))) {
    return false;
  }
  return hostname.includes('.');
};

const normalizeHostname = (hostname: string): string => hostname.toLowerCase().replace(/\.+$/u, '');

const parseUrl = (value: string): URL | undefined => {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
};

const isLoopbackHostname = (hostname: string): boolean => {
  const normalized = normalizeHostname(hostname);
  return normalized === 'localhost' || isLoopbackAddress(normalized);
};

/**
 * The exact origin of a caller-configured loopback server, or `undefined` when
 * the configured server is not loopback. Only this exact scheme, host and port
 * is exempt from the public HTTPS policy.
 */
const loopbackOriginOf = (serverUrl: string | undefined): string | undefined => {
  if (serverUrl === undefined) {
    return undefined;
  }
  const parsed = parseUrl(serverUrl);
  if (parsed === undefined) {
    return undefined;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined;
  }
  return isLoopbackHostname(parsed.hostname) ? parsed.origin : undefined;
};

const nonPublicError = (hostname: string): Error =>
  new Error(`remote MCP request host is not public (${hostname})`);

const assertPublicHost = (hostname: string): void => {
  if (isIpLiteral(hostname)) {
    if (!isPublicAddress(hostname)) {
      throw nonPublicError(hostname);
    }
    return;
  }
  if (!isPublicHostname(hostname)) {
    throw nonPublicError(hostname);
  }
};

const assertNoCredentials = (parsed: URL): void => {
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('remote MCP request URL must not include username or password credentials');
  }
};

/**
 * Applies the lexical destination policy. Answers the hostname that still needs
 * its resolved addresses checked, or `undefined` when the destination is the
 * configured loopback origin or an IP literal.
 */
const assertAllowedDestination = (
  parsed: URL,
  loopbackOrigin: string | undefined
): string | undefined => {
  assertNoCredentials(parsed);
  if (loopbackOrigin !== undefined && parsed.origin === loopbackOrigin) {
    return undefined;
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`remote MCP request must use https (${parsed.protocol})`);
  }
  const hostname = normalizeHostname(parsed.hostname);
  if (hostname.length === 0) {
    throw new Error('remote MCP request URL has no host');
  }
  assertPublicHost(hostname);
  return isIpLiteral(hostname) ? undefined : hostname;
};

interface DestinationPolicy {
  readonly loopbackOrigin: string | undefined;
  readonly resolveHostAddresses: ResolveHostAddresses | undefined;
  readonly signal: RemoteMcpAbort;
}

/**
 * A hostname whose resolved addresses passed the destination policy, kept so
 * the outbound transport can dial exactly the addresses that were checked.
 */
interface RemoteMcpResolvedDestination {
  readonly hostname: string;
  readonly addresses: readonly string[];
}

/**
 * Applies the destination policy, including checking every address a hostname
 * resolves to when the caller supplied a resolver. Answers the validated
 * hostname and a frozen copy of its addresses, or `undefined` when no lookup
 * was performed.
 */
const assertAllowedResolvedDestination = async (
  parsed: URL,
  policy: DestinationPolicy
): Promise<RemoteMcpResolvedDestination | undefined> => {
  const hostname = assertAllowedDestination(parsed, policy.loopbackOrigin);
  if (hostname === undefined || policy.resolveHostAddresses === undefined) {
    return undefined;
  }
  const addresses = await policy.resolveHostAddresses(hostname, policy.signal);
  if (addresses.length === 0 || !addresses.every(address => isPublicAddress(address))) {
    throw nonPublicError(hostname);
  }
  return Object.freeze({
    hostname,
    addresses: Object.freeze([...addresses]),
  });
};

export type { DestinationPolicy, RemoteMcpResolvedDestination, ResolveHostAddresses };
export { assertAllowedDestination, assertAllowedResolvedDestination, loopbackOriginOf };
