import { describe, expect, it } from 'vitest';
import { bounded, makeDeadline } from './http.js';
import type { RemoteMcpRequest } from './request.js';
import { loopbackOriginOf, type RemoteMcpResolvedDestination } from './url.js';

const expireLater = (): ReturnType<typeof makeDeadline> => makeDeadline(1_000, { aborted: false });
const ok = (): Response => new Response('{}', { status: 200 });
const localhostName = ['local', 'host'].join('');
const addressOf = (octets: readonly number[]): string => octets.join('.');
const publicAddress = addressOf([198, 51, 96, 10]);
const publicIpv6 = ['2001', 'db9', '0', '0', '0', '0', '0', '1'].join(':');
const rejectedResolutions: readonly (readonly [string, readonly string[]])[] = [
  ['loopback', ['127.0.0.1']],
  ['link-local', ['169.254.169.254']],
  ['private', ['10.0.0.5']],
  ['mixed public and private', [publicAddress, '10.0.0.5']],
  ['mapped loopback', ['::ffff:127.0.0.1']],
  ['empty', []],
];

type Pinned = (
  url: string | URL,
  init: RemoteMcpRequest,
  destination: RemoteMcpResolvedDestination
) => Promise<Response>;

interface AttemptFields {
  readonly serverUrl?: string;
  readonly resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>;
  readonly fetchPinned?: Pinned;
}

interface Attempt {
  allowed: boolean;
  called: number;
  pinnedCalled: number;
  seenUrl: string | URL | undefined;
  seenPinnedUrl: string | URL | undefined;
  seenPinnedInit: RemoteMcpRequest | undefined;
  seenPinnedDestination: RemoteMcpResolvedDestination | undefined;
  error: unknown;
}

const attempt = async (url: string | URL, fields: AttemptFields = {}): Promise<Attempt> => {
  const seen: Attempt = {
    allowed: false,
    called: 0,
    pinnedCalled: 0,
    seenUrl: undefined,
    seenPinnedUrl: undefined,
    seenPinnedInit: undefined,
    seenPinnedDestination: undefined,
    error: undefined,
  };
  const deadline = expireLater();
  const pinned = fields.fetchPinned;
  const host = {
    fetch: async (requested: string | URL) => {
      seen.called += 1;
      seen.seenUrl = requested;
      return ok();
    },
    ...(pinned === undefined
      ? {}
      : {
          fetchPinned: async (
            requested: string | URL,
            init: RemoteMcpRequest,
            destination: RemoteMcpResolvedDestination
          ) => {
            seen.pinnedCalled += 1;
            seen.seenPinnedUrl = requested;
            seen.seenPinnedInit = init;
            seen.seenPinnedDestination = destination;
            return pinned(requested, init, destination);
          },
        }),
    ...(fields.resolveHostAddresses === undefined
      ? {}
      : { resolveHostAddresses: fields.resolveHostAddresses }),
  };
  try {
    await bounded(host, deadline, fields.serverUrl)(url);
    seen.allowed = true;
  } catch (error) {
    seen.error = error;
  } finally {
    deadline.stop();
  }
  return seen;
};

describe('loopback destination recognition', () => {
  it.each([
    'http://127.0.0.2:4010/mcp',
    'http://127.255.255.254:4010/mcp',
    `http://${localhostName}.:4010/mcp`,
    'http://[::1]:4010/mcp',
  ])('recognizes %s as a configured loopback origin', async serverUrl => {
    expect(loopbackOriginOf(serverUrl)).toBe(new URL(serverUrl).origin);
    const result = await attempt(serverUrl, { serverUrl });
    expect(result.allowed).toBe(true);
    expect(result.called).toBe(1);
  });

  it('keeps the exemption on the exact configured origin', async () => {
    const configured = 'http://127.0.0.2:4010/mcp';
    const otherPort = await attempt('http://127.0.0.2:4011/mcp', { serverUrl: configured });
    expect(otherPort.allowed).toBeFalsy();
    expect(otherPort.called).toBe(0);
    const otherSuite = await attempt(`http://${localhostName}:4010/mcp`, {
      serverUrl: configured,
    });
    expect(otherSuite.allowed).toBeFalsy();
    expect(otherSuite.called).toBe(0);
  });

  it('does not exempt non-loopback hosts that resemble one', async () => {
    const configured = 'http://127.0.0.2:4010/mcp';
    const result = await attempt('http://127.0.0.1:4010/mcp', { serverUrl: configured });
    expect(result.allowed).toBeFalsy();
    expect(result.called).toBe(0);
  });
});

describe('resolved destination addresses', () => {
  it('allows a host when every resolved address is public', async () => {
    const resolved: string[] = [];
    const result = await attempt('https://example.test/mcp', {
      resolveHostAddresses: async hostname => {
        resolved.push(hostname);
        return [publicAddress, publicIpv6];
      },
      fetchPinned: async () => ok(),
    });
    expect(result.allowed).toBe(true);
    expect(result.called).toBe(0);
    expect(result.pinnedCalled).toBe(1);
    expect(result.seenPinnedDestination?.hostname).toBe('example.test');
    expect(result.seenPinnedDestination?.addresses).toEqual([publicAddress, publicIpv6]);
    expect(resolved).toEqual(['example.test']);
  });

  it.each(rejectedResolutions)(
    'rejects a host resolving to %s before fetch',
    async (_label, addresses) => {
      const result = await attempt('https://example.test/mcp', {
        resolveHostAddresses: async () => addresses,
      });
      expect(result.allowed).toBeFalsy();
      expect(result.called).toBe(0);
      expect(String(result.error)).toMatch(/not public/iu);
    }
  );

  it('rejects a host whose resolution fails before fetch', async () => {
    const result = await attempt('https://example.test/mcp', {
      resolveHostAddresses: async () => {
        throw new Error('name lookup failed');
      },
    });
    expect(result.allowed).toBeFalsy();
    expect(result.called).toBe(0);
  });
});

describe('resolved destination transport', () => {
  it('refuses a resolved hostname when the host has no pinned transport', async () => {
    const result = await attempt('https://example.test/mcp', {
      resolveHostAddresses: async () => [publicAddress],
    });
    expect(result.allowed).toBeFalsy();
    expect(result.called).toBe(0);
    expect(result.pinnedCalled).toBe(0);
    expect(String(result.error)).toMatch(/fetchPinned/iu);
  });

  it('sends resolved requests through the pinned transport with validated addresses', async () => {
    const source = [publicAddress];
    const result = await attempt('https://SERVER.example:443/mcp#section', {
      resolveHostAddresses: async () => source,
      fetchPinned: async (_url, _init, destination) => {
        expect(Object.isFrozen(destination)).toBe(true);
        expect(Object.isFrozen(destination.addresses)).toBe(true);
        source.push('10.0.0.5');
        return ok();
      },
    });
    expect(result).toMatchObject({
      allowed: true,
      called: 0,
      pinnedCalled: 1,
      seenPinnedUrl: 'https://server.example/mcp',
      seenPinnedInit: { redirect: 'manual', credentials: 'omit' },
      seenPinnedDestination: { hostname: 'server.example', addresses: [publicAddress] },
    });
    expect(result.seenPinnedInit?.signal).toBeDefined();
  });
});

describe('addresses that skip resolution', () => {
  it('does not resolve IP literals or the configured loopback origin', async () => {
    let resolved = 0;
    const resolver = async (): Promise<readonly string[]> => {
      resolved += 1;
      return ['10.0.0.5'];
    };
    const literal = await attempt(`https://${publicAddress}/mcp`, {
      resolveHostAddresses: resolver,
    });
    expect(literal.allowed).toBe(true);
    const loopbackUrl = 'http://127.0.0.2:4010/mcp';
    const loopback = await attempt(loopbackUrl, {
      serverUrl: loopbackUrl,
      resolveHostAddresses: resolver,
    });
    expect(loopback.allowed).toBe(true);
    expect(resolved).toBe(0);
  });
});

describe('host resolver receiver', () => {
  it('calls the resolver and pinned transport with their host as receiver', async () => {
    const deadline = expireLater();
    const receivers: unknown[] = [];
    const pinnedReceivers: unknown[] = [];
    const host = {
      fetch: async () => ok(),
      fetchPinned(this: unknown) {
        pinnedReceivers.push(this);
        return Promise.resolve(ok());
      },
      resolveHostAddresses(this: unknown, _hostname: string) {
        receivers.push(this);
        return Promise.resolve([publicAddress]);
      },
    };
    try {
      await bounded(host, deadline)('https://example.test/mcp');
    } finally {
      deadline.stop();
    }
    expect(receivers).toEqual([host]);
    expect(pinnedReceivers).toEqual([host]);
  });
});

describe('request handed to fetch', () => {
  it('uses the canonical validated URL', async () => {
    const result = await attempt('https://SERVER.example:443/mcp#section');
    expect(result.allowed).toBe(true);
    expect(result.called).toBe(1);
    expect(result.seenUrl).toBe('https://server.example/mcp');
    expect(result.seenUrl).toBeTypeOf('string');
  });
});
