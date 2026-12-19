import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';

/** An OAuth authorization URL the plugin refuses to hand to a browser. */
class RemoteMcpAuthorizationUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteMcpAuthorizationUrlError';
  }
}

const parseOctet = (part: string): number => (/^\d{1,3}$/u.test(part) ? Number(part) : Number.NaN);

const isOctet = (octet: number): boolean => Number.isInteger(octet) && octet >= 0 && octet <= 255;

const parseIpv4 = (hostname: string): readonly number[] | undefined => {
  const parts = hostname.split('.');
  if (parts.length !== 4) {
    return undefined;
  }
  const octets = parts.map(parseOctet);
  return octets.every(isOctet) ? octets : undefined;
};

const isNonPublicIpv4 = ([first = 0, second = 0, third = 0]: readonly number[]): boolean =>
  first === 0 ||
  first === 10 ||
  first === 127 ||
  (first === 100 && second >= 64 && second <= 127) ||
  (first === 169 && second === 254) ||
  (first === 172 && second >= 16 && second <= 31) ||
  (first === 192 && second === 0 && third === 0) ||
  (first === 192 && second === 0 && third === 2) ||
  (first === 192 && second === 88 && third === 99) ||
  (first === 192 && second === 168) ||
  (first === 198 && (second === 18 || second === 19)) ||
  (first === 198 && second === 51 && third === 100) ||
  (first === 203 && second === 0 && third === 113) ||
  first >= 224;

const ipv4Tail = /(?<address>\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/u;

const embeddedIpv6Groups = (ipv4: readonly number[]): string => {
  const [first = 0, second = 0, third = 0, fourth = 0] = ipv4;
  return `${((first << 8) | second).toString(16)}:${((third << 8) | fourth).toString(16)}`;
};

const expandEmbeddedIpv4 = (hostname: string): string | undefined => {
  const address = ipv4Tail.exec(hostname)?.groups?.['address'];
  if (address === undefined) {
    return hostname;
  }
  const ipv4 = parseIpv4(address);
  return ipv4 === undefined
    ? undefined
    : `${hostname.slice(0, -address.length)}${embeddedIpv6Groups(ipv4)}`;
};

const parseIpv6Groups = (part: string): readonly number[] | undefined => {
  if (part === '') {
    return [];
  }
  const groups = part.split(':');
  return groups.every(group => /^[0-9a-f]{1,4}$/iu.test(group))
    ? groups.map(group => Number.parseInt(group, 16))
    : undefined;
};

const joinIpv6Halves = (halves: readonly string[]): readonly number[] | undefined => {
  const [leftPart = '', rightPart] = halves;
  const left = parseIpv6Groups(leftPart);
  const right = rightPart === undefined ? [] : parseIpv6Groups(rightPart);
  if (left === undefined || right === undefined) {
    return undefined;
  }
  if (rightPart === undefined) {
    return left.length === 8 ? left : undefined;
  }
  const missing = 8 - left.length - right.length;
  return missing < 0 ? undefined : [...left, ...Array.from({ length: missing }, () => 0), ...right];
};

const expandIpv6 = (hostname: string): readonly number[] | undefined => {
  const withoutZone = hostname.split('%')[0] ?? '';
  const expanded = expandEmbeddedIpv4(withoutZone);
  if (expanded === undefined) {
    return undefined;
  }
  const halves = expanded.split('::');
  return halves.length > 2 ? undefined : joinIpv6Halves(halves);
};

const isZeroLeadingIpv6 = (groups: readonly number[]): boolean =>
  groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0;

const hex = (digits: string): number => Number.parseInt(digits, 16);

const isReservedIpv6 = ([first = 0, second = 0, third = 0]: readonly number[]): boolean =>
  (first === hex('0100') && second === 0 && third === 0) ||
  (first === hex('2001') && (second === 0 || second === hex('0DB8'))) ||
  (first === hex('2001') && second === hex('0002') && third === 0) ||
  (first & hex('FFF0')) === hex('3FF0') ||
  first === hex('3FFE');

const isNonPublicIpv6Scope = ([first = 0]: readonly number[]): boolean =>
  (first & hex('FE00')) === hex('FC00') ||
  (first & hex('FFC0')) === hex('FE80') ||
  (first & hex('FFC0')) === hex('FEC0') ||
  (first & hex('FF00')) === hex('FF00');

const isNonPublicTranslationIpv6 = ([first = 0, second = 0]: readonly number[]): boolean =>
  (first === hex('0064') && second === hex('FF9B')) || first === hex('2002');

const isNonPublicIpv6 = (hostname: string): boolean => {
  const groups = expandIpv6(hostname);
  return (
    groups === undefined ||
    isZeroLeadingIpv6(groups) ||
    isReservedIpv6(groups) ||
    isNonPublicIpv6Scope(groups) ||
    isNonPublicTranslationIpv6(groups)
  );
};

const NON_PUBLIC_SUFFIXES = [
  'corp',
  'home',
  'home.arpa',
  'internal',
  'intranet',
  'lan',
  'local',
  'localdomain',
  'localhost',
] as const;

const withoutBrackets = (hostname: string): string =>
  hostname.endsWith(']') && hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;

const normalizeHostname = (raw: string): string =>
  withoutBrackets(raw.toLowerCase()).replace(/\.+$/u, '');

const hasNonPublicSuffix = (hostname: string): boolean =>
  NON_PUBLIC_SUFFIXES.some(suffix => hostname === suffix || hostname.endsWith(`.${suffix}`));

const nonPublicAddress = (hostname: string): boolean | undefined => {
  const ipv4 = parseIpv4(hostname);
  if (ipv4 !== undefined) {
    return isNonPublicIpv4(ipv4);
  }
  if (/^[0-9.]+$/u.test(hostname)) {
    return true;
  }
  return hostname.includes(':') ? isNonPublicIpv6(hostname) : undefined;
};

const isNonPublicHostname = (rawHostname: string): boolean => {
  const hostname = normalizeHostname(rawHostname);
  if (hostname === '' || hasNonPublicSuffix(hostname)) {
    return true;
  }
  const address = nonPublicAddress(hostname);
  return address ?? !hostname.includes('.');
};

const isLoopbackIpv4 = ([
  first = 0,
  second = 0,
  third = 0,
  fourth = 0,
]: readonly number[]): boolean => first === 127 && second === 0 && third === 0 && fourth === 1;

const isLoopbackIpv6 = (hostname: string): boolean => {
  const groups = expandIpv6(hostname);
  return groups !== undefined && groups.slice(0, 7).every(group => group === 0) && groups[7] === 1;
};

const isLoopbackHostname = (rawHostname: string): boolean => {
  const hostname = normalizeHostname(rawHostname);
  if (hostname === 'localhost') {
    return true;
  }
  const ipv4 = parseIpv4(hostname);
  if (ipv4 !== undefined) {
    return isLoopbackIpv4(ipv4);
  }
  return hostname.includes(':') && isLoopbackIpv6(hostname);
};

const reject = (reason: string): never => {
  throw new RemoteMcpAuthorizationUrlError(reason);
};

const rejectCredentialsAndScheme = (authorizationUrl: URL): void => {
  if (authorizationUrl.username !== '' || authorizationUrl.password !== '') {
    reject('Remote MCP OAuth authorization URL must not include credentials.');
  }
  if (authorizationUrl.protocol !== 'http:' && authorizationUrl.protocol !== 'https:') {
    reject(
      `Remote MCP OAuth authorization URL must use http or https, not ${authorizationUrl.protocol}`
    );
  }
};

const allowSameOrigin = (authorizationUrl: URL, serverUrl: URL): boolean => {
  if (authorizationUrl.origin !== serverUrl.origin) {
    return false;
  }
  return (
    authorizationUrl.protocol === 'https:' ||
    (serverUrl.protocol === 'http:' && isLoopbackHostname(serverUrl.hostname))
  );
};

const isPlaintextDowngrade = (authorizationUrl: URL, serverUrl: URL): boolean =>
  authorizationUrl.protocol === 'http:' &&
  serverUrl.protocol === 'https:' &&
  authorizationUrl.hostname === serverUrl.hostname;

const assertCrossOriginAllowed = (authorizationUrl: URL, serverUrl: URL): void => {
  if (authorizationUrl.protocol !== 'https:') {
    if (isPlaintextDowngrade(authorizationUrl, serverUrl)) {
      reject('Remote MCP OAuth authorization URL must not downgrade an HTTPS server to HTTP.');
    }
    reject('Remote MCP OAuth authorization URL must use HTTPS across origins.');
  }
  if (isNonPublicHostname(authorizationUrl.hostname)) {
    reject('Remote MCP OAuth authorization URL must use a public host.');
  }
};

/**
 * Refuses an OAuth authorization URL that a browser must not be sent to.
 *
 * Same-origin HTTPS and loopback HTTP development endpoints stay available;
 * cross-origin endpoints must be public HTTPS origins.
 */
const assertAllowedAuthorizationUrl = (authorizationUrl: URL, serverUrl: URL): void => {
  rejectCredentialsAndScheme(authorizationUrl);
  if (authorizationUrl.origin === serverUrl.origin) {
    if (allowSameOrigin(authorizationUrl, serverUrl)) {
      return;
    }
    reject('Remote MCP OAuth authorization URL must not downgrade an HTTPS server to HTTP.');
  }
  assertCrossOriginAllowed(authorizationUrl, serverUrl);
};

const urlFrom = (serverUrl: string | URL): URL =>
  typeof serverUrl === 'string' ? new URL(serverUrl) : serverUrl;

/**
 * Wraps a provider so its redirect handler sees only authorization URLs the
 * policy allows. The caller's provider is left untouched; getters and methods
 * keep their receiver.
 */
const guardAuthorizationProvider = <P extends OAuthClientProvider>(
  provider: P,
  serverUrl: string | URL
): P => {
  const server = urlFrom(serverUrl);
  return new Proxy(provider, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (property === 'redirectToAuthorization' && typeof value === 'function') {
        return async (authorizationUrl: URL): Promise<void> => {
          assertAllowedAuthorizationUrl(authorizationUrl, server);
          await Reflect.apply(value, target, [authorizationUrl]);
        };
      }
      if (typeof value === 'function') {
        const bound: unknown = value.bind(target);
        return bound;
      }
      return value;
    },
  });
};

export {
  assertAllowedAuthorizationUrl,
  guardAuthorizationProvider,
  RemoteMcpAuthorizationUrlError,
};
