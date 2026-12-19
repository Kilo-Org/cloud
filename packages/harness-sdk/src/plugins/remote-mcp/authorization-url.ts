import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { isLoopbackHostname, isNonPublicHostname, parseIpv4 } from './authorization-host.js';

/** An OAuth authorization URL the plugin refuses to hand to a browser. */
class RemoteMcpAuthorizationUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteMcpAuthorizationUrlError';
  }
}

interface HttpAuthority {
  readonly protocol: 'http:' | 'https:';
  readonly authority: string;
}

interface HostAuthority {
  readonly protocol: 'http:' | 'https:';
  readonly hostname: string;
  readonly port: string;
  readonly hasCredentials: boolean;
}

interface HttpUrlParts {
  readonly protocol: 'http:' | 'https:';
  readonly hostname: string;
  readonly origin: string;
  readonly hasCredentials: boolean;
}

const asciiHostname = /^[a-z0-9._-]+$/u;
const bracketedIpv6 = /^\[[0-9a-f:.]+\]$/u;
const portDigits = /^\d+$/u;
const canonicalIpv4 = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/u;
const numericLastLabel = /^(?:\d+|0x[0-9a-f]*)$/u;
const schemePrefix = /^(?<scheme>[a-z][a-z0-9+.-]*):/iu;
const authorityEndPattern = /[/?#\\]/u;

const parseBracketedHostPort = (
  hostPort: string
): { hostname: string; port: string } | undefined => {
  const close = hostPort.indexOf(']');
  if (close === -1) {
    return undefined;
  }
  const hostname = hostPort.slice(0, close + 1).toLowerCase();
  if (!bracketedIpv6.test(hostname)) {
    return undefined;
  }
  const afterBracket = hostPort.slice(close + 1);
  if (afterBracket === '') {
    return { hostname, port: '' };
  }
  return afterBracket.startsWith(':')
    ? { hostname, port: afterBracket.slice(1) }
    : undefined;
};

const parseUnbracketedHostPort = (
  hostPort: string
): { hostname: string; port: string } | undefined => {
  const colon = hostPort.indexOf(':');
  if (colon !== -1 && hostPort.includes(':', colon + 1)) {
    return undefined;
  }
  const hostname = (colon === -1 ? hostPort : hostPort.slice(0, colon)).toLowerCase();
  if (!asciiHostname.test(hostname)) {
    return undefined;
  }
  return { hostname, port: colon === -1 ? '' : hostPort.slice(colon + 1) };
};

const parseHostPort = (
  hostPort: string
): { hostname: string; port: string } | undefined =>
  hostPort.startsWith('[')
    ? parseBracketedHostPort(hostPort)
    : parseUnbracketedHostPort(hostPort);

const isNonCanonicalHostname = (hostname: string): boolean => {
  if (hostname.startsWith('[')) {
    return false;
  }
  const normalized = hostname.replace(/\.+$/u, '');
  if (parseIpv4(normalized) !== undefined) {
    return !canonicalIpv4.test(normalized);
  }
  const lastLabel = normalized.slice(normalized.lastIndexOf('.') + 1);
  return numericLastLabel.test(lastLabel);
};

const parsePortNumber = (rawPort: string): number | undefined => {
  if (!portDigits.test(rawPort)) {
    return undefined;
  }
  const port = Number(rawPort);
  return Number.isSafeInteger(port) && port <= 65_535 ? port : undefined;
};

const isDefaultPort = (protocol: 'http:' | 'https:', port: string): boolean =>
  (protocol === 'https:' && port === '443') || (protocol === 'http:' && port === '80');

const canonicalPort = (protocol: 'http:' | 'https:', rawPort: string): string | undefined => {
  if (rawPort === '') {
    return '';
  }
  const port = parsePortNumber(rawPort);
  if (port === undefined) {
    return undefined;
  }
  const canonical = String(port);
  return isDefaultPort(protocol, canonical) ? '' : canonical;
};

const httpProtocolOf = (name: string | undefined): 'http:' | 'https:' | undefined => {
  if (name === 'https') {
    return 'https:';
  }
  return name === 'http' ? 'http:' : undefined;
};

const authorityOf = (afterSlashes: string): string | undefined => {
  const end = afterSlashes.search(authorityEndPattern);
  const authority = end === -1 ? afterSlashes : afterSlashes.slice(0, end);
  return authority === '' ? undefined : authority;
};

const splitHttpHref = (href: string): HttpAuthority | undefined => {
  const match = schemePrefix.exec(href);
  const protocol = httpProtocolOf(match?.groups?.['scheme']?.toLowerCase());
  if (protocol === undefined) {
    return undefined;
  }
  const remainder = href.slice(match?.[0].length ?? 0);
  if (!remainder.startsWith('//')) {
    return undefined;
  }
  const authority = authorityOf(remainder.slice(2));
  return authority === undefined ? undefined : { protocol, authority };
};

const parseAuthority = (split: HttpAuthority): HostAuthority | undefined => {
  const at = split.authority.lastIndexOf('@');
  const hostPort = at === -1 ? split.authority : split.authority.slice(at + 1);
  const parsed = parseHostPort(hostPort);
  if (parsed === undefined || isNonCanonicalHostname(parsed.hostname)) {
    return undefined;
  }
  const port = canonicalPort(split.protocol, parsed.port);
  if (port === undefined) {
    return undefined;
  }
  return { protocol: split.protocol, hostname: parsed.hostname, port, hasCredentials: at !== -1 };
};

const parseHttpUrl = (url: URL): HttpUrlParts | undefined => {
  const { href } = url;
  const split = splitHttpHref(href);
  if (split === undefined) {
    return undefined;
  }
  const parsed = parseAuthority(split);
  if (parsed === undefined) {
    return undefined;
  }
  const portSuffix = parsed.port === '' ? '' : `:${parsed.port}`;
  return {
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    origin: `${parsed.protocol}//${parsed.hostname}${portSuffix}`,
    hasCredentials: parsed.hasCredentials,
  };
};

const reject = (reason: string): never => {
  throw new RemoteMcpAuthorizationUrlError(reason);
};

const parseRequiredHttpUrl = (url: URL, message: string): HttpUrlParts =>
  parseHttpUrl(url) ?? reject(message);

const rejectCredentials = (authorization: HttpUrlParts, raw: URL): void => {
  if (authorization.hasCredentials || raw.username !== '' || raw.password !== '') {
    reject('Remote MCP OAuth authorization URL must not include credentials.');
  }
};

const allowSameOrigin = (authorization: HttpUrlParts, server: HttpUrlParts): boolean => {
  if (authorization.origin !== server.origin) {
    return false;
  }
  return (
    authorization.protocol === 'https:' ||
    (server.protocol === 'http:' && isLoopbackHostname(server.hostname))
  );
};

const isPlaintextDowngrade = (authorization: HttpUrlParts, server: HttpUrlParts): boolean =>
  authorization.protocol === 'http:' &&
  server.protocol === 'https:' &&
  authorization.hostname === server.hostname;

const assertCrossOriginAllowed = (authorization: HttpUrlParts, server: HttpUrlParts): void => {
  if (authorization.protocol !== 'https:') {
    if (isPlaintextDowngrade(authorization, server)) {
      reject('Remote MCP OAuth authorization URL must not downgrade an HTTPS server to HTTP.');
    }
    reject('Remote MCP OAuth authorization URL must use HTTPS across origins.');
  }
  if (isNonPublicHostname(authorization.hostname)) {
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
  const authorization = parseRequiredHttpUrl(
    authorizationUrl,
    'Remote MCP OAuth authorization URL must be a well-formed http or https URL.'
  );
  rejectCredentials(authorization, authorizationUrl);
  const server = parseRequiredHttpUrl(
    serverUrl,
    'Remote MCP server URL must be a well-formed http or https URL.'
  );
  if (authorization.origin !== server.origin) {
    assertCrossOriginAllowed(authorization, server);
    return;
  }
  if (!allowSameOrigin(authorization, server)) {
    reject('Remote MCP OAuth authorization URL must not downgrade an HTTPS server to HTTP.');
  }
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
  let server: URL | undefined = typeof serverUrl === 'string' ? undefined : serverUrl;
  const resolveServer = (): URL => (server ??= urlFrom(serverUrl));
  // An empty proxy target keeps method binding valid when the provider is frozen.
  // eslint-disable-next-line typescript/no-unsafe-type-assertion
  return new Proxy(
    {},
    {
      get(_target, property) {
        const value: unknown = Reflect.get(provider, property, provider);
        if (property === 'redirectToAuthorization' && typeof value === 'function') {
          return async (authorizationUrl: URL): Promise<void> => {
            assertAllowedAuthorizationUrl(authorizationUrl, resolveServer());
            await Reflect.apply(value, provider, [authorizationUrl]);
          };
        }
        if (typeof value === 'function') {
          const bound: unknown = value.bind(provider);
          return bound;
        }
        return value;
      },
      set(_target, property, value) {
        return Reflect.set(provider, property, value, provider);
      },
      has(_target, property) {
        return Reflect.has(provider, property);
      },
      deleteProperty(_target, property) {
        return Reflect.deleteProperty(provider, property);
      },
      defineProperty(_target, property, descriptor) {
        return Reflect.defineProperty(provider, property, descriptor);
      },
      ownKeys() {
        return Reflect.ownKeys(provider);
      },
      getOwnPropertyDescriptor(_target, property) {
        const descriptor = Reflect.getOwnPropertyDescriptor(provider, property);
        return descriptor === undefined ? undefined : { ...descriptor, configurable: true };
      },
    }
  ) as P;
};

export {
  assertAllowedAuthorizationUrl,
  guardAuthorizationProvider,
  RemoteMcpAuthorizationUrlError,
};
