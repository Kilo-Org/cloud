/**
 * The URL policy for remote MCP: where a remote server may send the client.
 *
 * OAuth discovery is metadata a malicious server writes, and every endpoint it
 * names — protected-resource metadata, authorization-server metadata, a token
 * or registration endpoint, the browser authorization URL — is a URL this
 * client would otherwise fetch or open. A remote server may only point at
 * public HTTPS endpoints. A caller that explicitly named a local loopback
 * server keeps exact same-origin access so local development still works, and
 * nothing else.
 */

class RemoteMcpUrlPolicyError extends Error {
  override name = 'RemoteMcpUrlPolicyError';
}

interface RemoteMcpUrlPolicy {
  /** Refuses a URL before anything contacts it, and remembers the first refusal. */
  readonly validate: (url: string | URL) => void;
  /** Refuses a redirect response, and remembers the refusal. */
  readonly rejectRedirect: () => never;
  /** The first refusal this operation recorded, if any. */
  readonly violation: () => RemoteMcpUrlPolicyError | undefined;
  /** Throws the recorded refusal, when discovery swallowed the first throw. */
  readonly throwIfViolated: () => void;
}

interface RemoteMcpUrlPolicyState {
  violation: RemoteMcpUrlPolicyError | undefined;
}

interface RemoteMcpUrlTarget {
  readonly server: URL;
  readonly loopback: boolean;
}

const parseUrl = (value: string | URL): URL | undefined => {
  try {
    return new URL(typeof value === 'string' ? value : value.href);
  } catch {
    return undefined;
  }
};

const hasCredentials = (url: URL): boolean => url.username !== '' || url.password !== '';

const normalHost = (hostname: string): string => hostname.toLowerCase().replace(/\.+$/u, '');

const octetsOf = (host: string): readonly number[] | undefined => {
  const parts = host.split('.');
  if (parts.length !== 4) {
    return undefined;
  }
  const values = parts.map(Number);
  return values.every(value => Number.isInteger(value) && value >= 0 && value <= 255)
    ? values
    : undefined;
};

const isBlockedIpv4 = (a: number, b: number, c: number): boolean =>
  a === 0 ||
  a === 10 ||
  a === 127 ||
  (a === 100 && b >= 64 && b <= 127) ||
  (a === 169 && b === 254) ||
  (a === 172 && b >= 16 && b <= 31) ||
  (a === 192 && b === 0 && (c === 0 || c === 2)) ||
  (a === 192 && b === 88 && c === 99) ||
  (a === 192 && b === 168) ||
  (a === 198 && (b === 18 || b === 19)) ||
  (a === 198 && b === 51 && c === 100) ||
  (a === 203 && b === 0 && c === 113);

const isPublicIpv4 = (host: string): boolean => {
  const octets = octetsOf(host);
  if (octets === undefined) {
    return false;
  }
  const a = octets[0] ?? -1;
  const b = octets[1] ?? -1;
  const c = octets[2] ?? -1;
  return !isBlockedIpv4(a, b, c) && a < 224;
};

const parseIpv6Part = (part: string): readonly number[] | undefined => {
  if (part.length === 0) {
    return [];
  }
  const pieces = part.split(':');
  const groups: number[] = [];
  for (const piece of pieces) {
    if (!/^[0-9a-f]{1,4}$/u.test(piece)) {
      return undefined;
    }
    groups.push(Number.parseInt(piece, 16));
  }
  return groups;
};

const expandIpv6Halves = (halves: readonly string[]): readonly number[] | undefined => {
  const left = parseIpv6Part(halves[0] ?? '');
  const right = halves.length === 2 ? parseIpv6Part(halves[1] ?? '') : [];
  if (left === undefined || right === undefined) {
    return undefined;
  }
  if (halves.length === 1) {
    return left.length === 8 ? left : undefined;
  }
  const missing = 8 - left.length - right.length;
  return missing > 0 ? [...left, ...Array.from({ length: missing }, () => 0), ...right] : undefined;
};

const parseIpv6Groups = (host: string): readonly number[] | undefined => {
  const lowered = host.toLowerCase();
  const bare = lowered.startsWith('[') && lowered.endsWith(']') ? lowered.slice(1, -1) : lowered;
  if (bare.length === 0 || bare.includes('%')) {
    return undefined;
  }
  const halves = bare.split('::');
  return halves.length > 2 ? undefined : expandIpv6Halves(halves);
};

const isPublicIpv6Prefix = (first: number, second: number): boolean =>
  first >= 0x2000 &&
  first <= 16383 &&
  !(first === 0x2001 && second < 0x0200) &&
  !(first === 0x2001 && second === 3512) &&
  first !== 0x2002 &&
  !(first === 16383 && second < 0x1000);

const isPublicIpv6 = (groups: readonly number[]): boolean =>
  isPublicIpv6Prefix(groups[0] ?? 0, groups[1] ?? 0);

const isBlockedHostname = (host: string): boolean => {
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return true;
  }
  if (
    host.endsWith('.local') ||
    host.endsWith('.localdomain') ||
    host.endsWith('.internal') ||
    host === 'home.arpa' ||
    host.endsWith('.home.arpa')
  ) {
    return true;
  }
  if (host === 'metadata.goog' || host.endsWith('.metadata.goog')) {
    return true;
  }
  return !host.includes('.');
};

const isIpv4Host = (host: string): boolean => /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host);

const isIpv6Host = (host: string): boolean => host.startsWith('[') || host.includes(':');

const isPublicIpv6Host = (host: string): boolean => {
  const groups = parseIpv6Groups(host);
  return groups !== undefined && isPublicIpv6(groups);
};

const isPublicHost = (hostname: string): boolean => {
  const host = normalHost(hostname);
  if (host.length === 0) {
    return false;
  }
  if (isIpv4Host(host)) {
    return isPublicIpv4(host);
  }
  if (isIpv6Host(host)) {
    return isPublicIpv6Host(host);
  }
  return !/^[0-9.]+$/u.test(host) && !isBlockedHostname(host);
};

const isLoopbackHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
};

const isLoopbackEndpoint = (url: URL): boolean => {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return false;
  }
  return !hasCredentials(url) && isLoopbackHost(url.hostname);
};

const isPublicHttps = (url: URL): boolean =>
  url.protocol === 'https:' && !hasCredentials(url) && isPublicHost(url.hostname);

const serverTarget = (serverUrl: string): RemoteMcpUrlTarget => {
  const server = parseUrl(serverUrl);
  if (server === undefined || hasCredentials(server)) {
    throw new RemoteMcpUrlPolicyError('the remote server URL is not allowed');
  }
  const loopback = isLoopbackEndpoint(server);
  if (!loopback && !isPublicHttps(server)) {
    throw new RemoteMcpUrlPolicyError('the remote server URL is not allowed');
  }
  return { server, loopback };
};

const targetAllowed = (target: RemoteMcpUrlTarget, url: string | URL): boolean => {
  const parsed = parseUrl(url);
  if (parsed === undefined || hasCredentials(parsed)) {
    return false;
  }
  return (target.loopback && parsed.origin === target.server.origin) || isPublicHttps(parsed);
};

const recordViolation = (state: RemoteMcpUrlPolicyState): RemoteMcpUrlPolicyError => {
  state.violation ??= new RemoteMcpUrlPolicyError(
    'the remote server asked for a URL that is not allowed'
  );
  return state.violation;
};

const validateTarget = (
  target: RemoteMcpUrlTarget,
  state: RemoteMcpUrlPolicyState,
  url: string | URL
): void => {
  if (state.violation !== undefined) {
    throw state.violation;
  }
  if (!targetAllowed(target, url)) {
    throw recordViolation(state);
  }
};

const checkViolation = (state: RemoteMcpUrlPolicyState): void => {
  if (state.violation !== undefined) {
    throw state.violation;
  }
};

const makeUrlPolicy = (serverUrl: string): RemoteMcpUrlPolicy => {
  const target = serverTarget(serverUrl);
  const state: RemoteMcpUrlPolicyState = { violation: undefined };
  const validate = (url: string | URL): void => {
    validateTarget(target, state, url);
  };
  return {
    validate,
    rejectRedirect: () => {
      throw recordViolation(state);
    },
    violation: () => state.violation,
    throwIfViolated: () => {
      checkViolation(state);
    },
  };
};

export type { RemoteMcpUrlPolicy };
export { makeUrlPolicy, RemoteMcpUrlPolicyError };
