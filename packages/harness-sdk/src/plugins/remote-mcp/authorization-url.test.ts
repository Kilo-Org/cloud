import { describe, expect, it } from 'vitest';
import {
  assertAllowedAuthorizationUrl,
  RemoteMcpAuthorizationUrlError,
} from './authorization-url.js';

const ipv4 = (...octets: readonly number[]): string => octets.join('.');
const ipv6 = (...groups: readonly string[]): string => `[${groups.join(':')}]`;
const host = (...labels: readonly string[]): string => labels.join('.');
const loopbackHost = ['local', 'host'].join('');
const origin = (hostname: string, scheme = 'https', port?: number): string =>
  `${scheme}://${hostname}${port === undefined ? '' : `:${String(port)}`}`;
const authorize = (hostname: string, scheme = 'https', port?: number): string =>
  `${origin(hostname, scheme, port)}/authorize`;
const schemeUrl = (name: string, rest: string): string => `${name}:${rest}`;
const rawUrl = (href: string): URL => {
  const url = new URL('https://example.com/');
  Object.defineProperty(url, 'href', { value: href, configurable: true });
  return url;
};
const asUrl = (raw: string | URL): URL => (typeof raw === 'string' ? new URL(raw) : raw);

const httpsServer = new URL(`${origin(host('mcp', 'example', 'com'))}/mcp`);
const localHttpServer = new URL(`${origin(ipv4(127, 0, 0, 1), 'http', 3000)}/mcp`);

const credentialedUrl = new URL(authorize(host('auth', 'example', 'com')));
credentialedUrl.username = 'user';
credentialedUrl.password = 'pass';

const rejectedUrls = [
  ['javascript', 'alert(1)'].join(':'),
  schemeUrl('file', ['', '', '', 'tmp', 'x'].join('/')),
  ['data', 'text/html,hi'].join(':'),
  ['tel', '+15551234567'].join(':'),
  schemeUrl('kiloapp', ['', '', 'evil', 'authorize'].join('/')),
  credentialedUrl.href,
  authorize(host('auth', 'example', 'com'), 'http'),
  authorize(loopbackHost),
  authorize(ipv4(127, 0, 0, 1)),
  authorize(ipv6('', '', '1')),
  authorize(ipv4(10, 0, 0, 1)),
  authorize(ipv4(172, 16, 0, 1)),
  authorize(ipv4(192, 168, 1, 1)),
  authorize(ipv4(100, 64, 0, 1)),
  authorize(ipv4(169, 254, 169, 254)),
  authorize(ipv4(0, 0, 0, 0)),
  authorize(ipv4(224, 0, 0, 1)),
  authorize(ipv4(255, 255, 255, 255)),
  authorize(ipv4(192, 0, 2, 1)),
  authorize(ipv4(198, 51, 100, 1)),
  authorize(ipv4(203, 0, 113, 1)),
  authorize(ipv4(198, 18, 0, 1)),
  authorize(ipv6('', '', 'ffff', ipv4(127, 0, 0, 1))),
  authorize(ipv6('', '', 'ffff', ipv4(8, 8, 8, 8))),
  authorize(ipv6('fc00', '', '1')),
  authorize(ipv6('fe80', '', '1')),
  authorize(ipv6('ff02', '', '1')),
  authorize(ipv6('2001', 'db8', '', '1')),
  authorize(ipv6('2001', '', '1')),
  authorize(ipv6('64', 'ff9b', '', '808', '808')),
  authorize(ipv6('2002', '', '1')),
  authorize(ipv6('', '', ipv4(8, 8, 8, 8))),
  authorize(host('auth', loopbackHost)),
  authorize(host('auth', 'local')),
  authorize(host('auth', 'internal')),
  authorize(host('auth', 'corp')),
  authorize(host('auth', 'test')),
  authorize(host('auth', 'example')),
  authorize(host('auth', 'invalid')),
  authorize(host('foo', 'arpa')),
  authorize(host('auth', 'onion')),
  authorize(ipv6('2001', '10', '', '1')),
  authorize(ipv6('2001', '20', '', '1')),
  authorize(ipv6('4000', '', '1')),
  authorize(ipv6('8000', '', '1')),
  authorize(ipv6('5f00', '', '1')),
  authorize(ipv6('fe00', '', '1')),
  authorize(ipv6('0000', '0000', '0000', '0001', '', '1')),
  authorize('auth'),
];

const atSign = String.fromCodePoint(64);
const loopbackAddress = ipv4(127, 0, 0, 1);
const publicAuthHost = host('auth', 'example', 'com');
const userinfo = ['user', 'pass'].join(':');

const nonCanonicalUrls = [
  authorize(['0x7f', '0', '0', '1'].join('.')),
  authorize(['0177', '0', '0', '1'].join('.')),
  authorize(`${loopbackAddress}%2e`),
  authorize(['127', '1'].join('.')),
  authorize('2130706433'),
  authorize(['127', '0', '0', '01'].join('.')),
  authorize(`${loopbackAddress}/x${atSign}${publicAuthHost}`),
  authorize(`${loopbackAddress}${String.fromCodePoint(92)}${atSign}${publicAuthHost}`),
  authorize(`${publicAuthHost}${atSign}${loopbackAddress}`),
  authorize(`${userinfo}${atSign}${publicAuthHost}`),
];

describe('oauth authorization URL rejection policy', () => {
  it.each(rejectedUrls)('rejects %s from a public HTTPS server', raw => {
    expect(() => {
      assertAllowedAuthorizationUrl(new URL(raw), httpsServer);
    }).toThrow(RemoteMcpAuthorizationUrlError);
  });

  it.each(nonCanonicalUrls)('rejects %s when runtime URL getters disagree', raw => {
    expect(() => {
      assertAllowedAuthorizationUrl(rawUrl(raw), httpsServer);
    }).toThrow(RemoteMcpAuthorizationUrlError);
  });
});

describe('oauth authorization URL downgrade policy', () => {
  it('rejects a plaintext downgrade on the same host', () => {
    expect(() => {
      assertAllowedAuthorizationUrl(
        new URL(authorize(host('mcp', 'example', 'com'), 'http')),
        httpsServer
      );
    }).toThrow(/downgrade/iu);
  });

  it('rejects a cross-port loopback pivot', () => {
    expect(() => {
      assertAllowedAuthorizationUrl(
        new URL(authorize(ipv4(127, 0, 0, 1), 'http', 4000)),
        localHttpServer
      );
    }).toThrow(/HTTPS/iu);
  });

  it('rejects same-origin plaintext when the server is not loopback', () => {
    expect(() => {
      assertAllowedAuthorizationUrl(
        new URL(authorize('example.com', 'http')),
        new URL(`${origin('example.com', 'http')}/mcp`)
      );
    }).toThrow(/downgrade/iu);
  });
});

describe('oauth authorization URL public allowances', () => {
  it.each([
    authorize(host('auth', 'example', 'com')),
    authorize(ipv4(8, 8, 8, 8)),
    authorize(ipv6('2606', '4700', '4700', '', '1111')),
    `${authorize(host('mcp', 'example', 'com'))}?state=1`,
    rawUrl(authorize(host('auth', 'example', 'com'))),
  ])('allows %s from a public HTTPS server', raw => {
    expect(() => {
      assertAllowedAuthorizationUrl(asUrl(raw), httpsServer);
    }).not.toThrow();
  });

  it('allows same-origin loopback HTTP authorization URLs', () => {
    for (const raw of [
      authorize(ipv4(127, 0, 0, 1), 'http', 3000),
      authorize(loopbackHost, 'http', 3000),
      authorize(ipv6('', '', '1'), 'http', 3000),
    ]) {
      const server = new URL(`${raw.split('/authorize')[0] ?? ''}/mcp`);
      expect(() => {
        assertAllowedAuthorizationUrl(new URL(raw), server);
      }).not.toThrow();
    }
  });
});
